// The session side of a fixture's channel, with the runtime's contract: a write is
// answered only by the session's own state, stamped with the newest edit it had seen,
// and credited streams go to the views that hold them open.
import { topic } from '@lib/orchestrator/protocol';
import { withValue } from '@lib/orchestrator/state-patch';
import { CreditedDelivery, changedFields } from '@orchestrator/credited-stream';

/** `?latency=150` holds each write back, as a busy session would. */
const latencyMs = Number(new URLSearchParams(location.search).get('latency')) || 0;

export function sessionChannel(ch, name, { state, contract, onWrite = () => {} }) {
  const edits = new Map();
  const streams = Object.entries(contract.streams ?? {}).map(([key, codec]) => {
    const delivery = new CreditedDelivery(codec, (peer, id, wire) => peer.emit(topic.stream(name, key), { id, wire }), console.error);
    ch.on(topic.streamAck(name, key), ({ id, reseed }) => delivery.acknowledge(ch, id, !!reseed));
    return { key, delivery, value: contract.telemetry[key] };
  });
  ch.onFrameInterest(() => {
    for (const { key, delivery, value } of streams) {
      const wanted = ch.hasFrameInterest(topic.stream(name, key));
      if (wanted && !delivery.has(ch)) delivery.subscribe(ch, value);
      else if (!wanted) delivery.unsubscribe(ch);
    }
  });
  ch.on(topic.setState(name), ({ key, value, edit }) => {
    if (!Object.hasOwn(state, key)) return;
    const apply = () => {
      edits.set(key, edit);
      state[key] = value;
      onWrite(key, value);
    };
    if (latencyMs) setTimeout(apply, latencyMs);
    else apply();
  });
  function setState(key, value) {
    state[key] = value;
    ch.emit(topic.state(name), { key, value, edit: edits.get(key) });
  }
  ch.handle(topic.patch(name), async ({ set }) => {
    if (latencyMs) await new Promise(resolve => setTimeout(resolve, latencyMs));
    for (const [path, value] of Object.entries(set)) {
      const key = path.split('.', 1)[0];
      setState(key, withValue(state, path, value)[key]);
      onWrite(key, state[key]);
    }
    return { rev: 0, set };
  });
  return {
    setState,
    telemetry(values) {
      const plain = { ...values };
      for (const stream of streams) {
        if (!(stream.key in plain)) continue;
        const next = plain[stream.key];
        delete plain[stream.key];
        stream.delivery.publish(changedFields(stream.value, next));
        stream.value = next;
      }
      ch.emit(topic.telemetry(name), plain);
    },
  };
}
