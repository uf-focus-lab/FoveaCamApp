// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Answers the exposure and gain rows of a tile's menu, as the `cameras` session would.
import { topic } from '@lib/orchestrator/protocol';

/** `without`: the values the app has its own controls for; `holder`: names the run that holds the exposure of a fovea, or null. */
export function installCamerasFixture(ch, { serials, without = {}, holder = () => null }) {
  const role = Object.fromEntries(Object.entries(serials).map(([role, serial]) => [serial, role]));
  const set = Object.fromEntries(Object.values(serials).map(serial => [serial, {
    exposure: { value: 4400, min: 20, max: 30_000, auto: 'Off' }, gain: { value: 3, min: 0, max: 47, auto: 'Off' },
  }]));
  let synced = true;
  const OTHER = { L: 'R', R: 'L' };
  const other = (serial, key) => {
    const side = synced && OTHER[role[serial]], { value, auto } = side ? set[serials[side]][key] : {};
    return side ? { role: side, value, auto } : null;
  };
  const values = serial => set[serial] ? Object.fromEntries(['exposure', 'gain'].map(key => [key,
    without[role[serial]]?.includes(key) ? null
      : { ...set[serial][key], holder: key === 'exposure' && role[serial] !== 'C' ? holder() : null, autoBlocked: null, other: other(serial, key) }]).concat([['synced', role[serial] === 'C' ? null : synced], ['format', 'BayerRG12p']])) : null;
  ch.handle(topic.command('cameras', 'cameraValues'), ({ serial }) => values(serial));
  ch.handle(topic.command('cameras', 'setCameraValue'), ({ serial, key, value, auto = 'Off' }) => {
    for (const each of role[serial] !== 'C' && synced ? [serials.L, serials.R] : [serial])
      Object.assign(set[each][key], { auto }, value !== undefined && { value });
    return values(serial);
  });
  ch.handle(topic.command('cameras', 'setFoveaSync'), ({ on }) => { synced = on; });
}
