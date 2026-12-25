// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Each eye's native servo onto its marker: marker -> marker-servo -> mirror-out. The
// session declares it, sets it and takes it away; no detection passes through here.
// spec: docs/spec/application/calibration.md#marker-servo

import type { Pos } from "@lib/eyes";
import { EYES, type Eye } from "@lib/eyes";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { Camera } from "core/Aravis";
import { report } from "./diagnostics.js";
import { ownGraph, type Description, type Node } from "./graph.js";
import { markerNodes } from "./graph-nodes.js";
import type { Roles } from "./marker-calibration.js";
import type { MotionLease } from "./motion-node.js";
import type { OverrideSlot } from "./pid-node.js";

type Params = Extract<Node, { kind: "marker-servo" }>["params"];
export type MarkerServoParams = Omit<Params, "hold" | "run">;

/** What a `marker-servo` node shows its taps. */
export interface MarkerServoResult {
  run: number;
  seen: boolean;
  at: Pos;
  /** The setpoint stopped at the lane's range. */
  limited: boolean;
  refused?: string;
}

const servoNode = (owner: string, eye: Eye): string => nodeId.win(owner, "servo", eye);
const mirrorNode = (owner: string, eye: Eye): string => nodeId.win(owner, "mirror", eye);

export function markerServoGraph(owner: string, cameras: Roles<Camera>, params: Record<Eye, Params>): Description {
  const nodes = markerNodes(cameras);
  const wide = nodeId.detect(cameras.C.serial);
  for (const eye of EYES) {
    nodes[servoNode(owner, eye)] = { kind: "marker-servo", inputs: [nodeId.detect(cameras[eye].serial), wide], params: params[eye] };
    nodes[mirrorNode(owner, eye)] = { kind: "mirror-out", inputs: [servoNode(owner, eye)], params: {} };
  }
  return { nodes };
}

type Aim = Extract<Node, { kind: "marker-aim" }>["params"];

/** The wide camera's marker pointing both mirrors, open loop. */
export function markerAimNodes(owner: string, wide: Camera, params: Aim) {
  const aim = nodeId.win(owner, "aim"), mirror = nodeId.win(owner, "mirror");
  const nodes: Record<string, Node> = {
    [aim]: { kind: "marker-aim", inputs: [nodeId.detect(wide.serial)], params },
    [mirror]: { kind: "mirror-out", inputs: [aim], params: {} },
  };
  return { aim, mirror, nodes };
}

export interface MarkerServoOptions {
  owner: string;
  cameras: Roles<Camera>;
  /** The lease of both eyes; `drive` where a motion session keeps the links. */
  lease: Pick<MotionLease, "linkPose" | "drive">;
  drive?: (eye: Eye, source: string | null) => void;
  /** Read again by `refresh`. */
  params(eye: Eye): MarkerServoParams;
  /** An eye's refusal, and null once a setpoint is taken again. Without it the
   *  first refusal of a run is reported. */
  onRefusal?: (eye: Eye, fault: string | null) => void;
}

export interface MarkerServo {
  /** Takes the parameters as they are now; the eyes go on from where they are. */
  refresh(): void;
  /** Goes on from the pose the mirrors were last told: after a halt or with a new controller. */
  restart(): void;
  /** The eye's last setpoint was held at the lane's range, or refused. */
  atLimit(eye: Eye): boolean;
  /** The operator's pin on each eye; the servo goes on from it when it is released. */
  readonly override: Record<Eye, OverrideSlot<Pos>>;
  stop(): void;
}

export function startMarkerServo({ owner, cameras, lease, params, onRefusal, ...opts }: MarkerServoOptions): MarkerServo {
  const links = new Map<Eye, () => void>();
  const drive = opts.drive ?? ((eye, source) => {
    links.get(eye)?.();
    links.delete(eye);
    if (source) links.set(eye, lease.drive(eye, source));
  });
  const pins: Record<Eye, Pos | null> = { L: null, R: null };
  const last: Record<Eye, MarkerServoResult | null> = { L: null, R: null };
  let run = 1;
  const all = (eye: Eye): Params => ({ ...params(eye), run, ...(pins[eye] && { hold: pins[eye] }) });

  let drop: () => unknown = () => {};
  const graph = ownGraph({ defer: (cleanup) => void (drop = cleanup) }, `${owner}/servo`);
  graph.apply(markerServoGraph(owner, cameras, { L: all("L"), R: all("R") }));
  const refresh = (eye: Eye) => graph.setParams<"marker-servo">(servoNode(owner, eye), all(eye));

  function show(eye: Eye, result: MarkerServoResult): void {
    const { refused = null } = result, before = last[eye]?.refused ?? null;
    last[eye] = result;
    if (refused === before) return;
    if (onRefusal) onRefusal(eye, refused);
    else if (refused) report("marker-servo", `Mirror setpoint refused: ${refused}`, "warning");
  }
  const ends = EYES.flatMap((eye) => [
    graph.tap<MarkerServoResult>(servoNode(owner, eye), "telemetry", (result) => show(eye, result)),
    lease.linkPose(eye, servoNode(owner, eye)),
  ]);
  for (const eye of EYES) drive(eye, mirrorNode(owner, eye));

  const slot = (eye: Eye): OverrideSlot<Pos> => {
    const pin = (at: Pos | null) => {
      pins[eye] = at;
      refresh(eye);
    };
    return {
      get engaged() { return pins[eye] !== null; },
      get value() { return pins[eye]; },
      engage: pin,
      update: pin,
      release: () => pin(null),
    };
  };
  return {
    refresh: () => EYES.forEach(refresh),
    restart() {
      run++;
      EYES.forEach(refresh);
      for (const eye of EYES) drive(eye, mirrorNode(owner, eye));
    },
    atLimit: (eye) => !!last[eye]?.limited || !!last[eye]?.refused,
    override: { L: slot("L"), R: slot("R") },
    stop() {
      for (const eye of EYES) drive(eye, null);
      for (const end of ends) end();
      drop();
    },
  };
}
