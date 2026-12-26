// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
declare module "core" {
    /** Path to the resolved native module injected by JS loader */
    export const __origin__: string;

    // Explicitly cleanup all resources (cameras, streams, frames, etc.)
    export function cleanup(): void;

    /**
     * Install native crash-site tracing (teardown-hardening): a
     * `std::set_terminate` hook plus SIGABRT/SIGSEGV/SIGBUS handlers that print
     * a symbolicatable native backtrace (and, for terminate, the uncaught
     * exception message) to stderr, then RE-RAISE so the process still dies with
     * the same signal / exit code (exit 6 still triggers the janitor). Idempotent
     * — call once at orchestrator-process boot.
     */
    export function installCrashHandler(): void;

    /**
     * THE native host time authority: libc++
     * `std::chrono::steady_clock` as integer nanoseconds (bigint). Every
     * clock-calibration offset the native layer computes/stores — and every
     * OWNER-APPLIED frame timestamp on a calibrated camera — is in THIS
     * domain. JS time code must delegate here instead of `hrtime.bigint()`
     * (not guaranteed the same Darwin clock domain): one authority only.
     */
    export function steadyNowNs(): bigint;

    /**
     * The live RECORDER BRICK (hand-rolled C++ MCAP
     * writer + free-running writer thread fed by producer-seam record taps).
     * Driven by `@orchestrator/recorder-node` — nothing per-frame crosses this
     * boundary. Handle-based; all fovea schema/metadata constants are passed IN
     * (docs/schema stays the single source of truth).
     */
    /**
     * Native port/pipe substrate —
     * root-object-only namespace (the Recorder precedent). Production ports
     * hang off brick objects (`tracker.track_out`, `imm.measure_in`); this
     * namespace carries the class registrations + the HARDWARE-FREE test
     * hooks the port tests drive.
     */
    export namespace Port {
        /** Push-driven TrackResult source with a `track_out` port (tag
         *  "track"). Test-only. */
        function createTestTrackSource(nodeId: string): {
            readonly track_out: import("./types").OutPort<
                import("core/Tracker").TrackResult
            >;
            push(result: {
                found: boolean;
                overridden?: boolean;
                center: { x: number; y: number } | null;
                bbox?: { x: number; y: number; width: number; height: number } | null;
                seq?: number;
                deviceTimestamp?: bigint;
            }): void;
            release(): void;
        };
        /** Counting TrackResult sink with a `track_in` port. `tag` overrides
         *  the runtime tag (mismatch tests); `port` names the edge port
         *  (default "measure"). Test-only. */
        function createTestTrackSink(
            nodeId: string,
            tag?: string,
            port?: string,
        ): {
            readonly track_in: import("./types").InPort<
                import("core/Tracker").TrackResult
            >;
            count(): number;
            seqs(): number[];
            stall(ms: number): void;
            release(): void;
        };
    }

    export namespace Testing {
        function enableFakeCamera(): void;
        /** The name of every live thread of this process, "" for an unnamed one. */
        function threadNames(): string[];
        /** The law of the graph kind `vergence`: each call gives it what it names, times in ms. */
        function vergenceLaw(): (input: {
            now: number;
            params?: Omit<import("core/Graph").Kinds["vergence"]["params"], "scale" | "set" | "follow" | "turn">;
            dof?: Partial<Record<"panX" | "panY" | "verge" | "v_shift", number>>;
            target?: { x: number; y: number };
            pair?: { L: { x: number; y: number }; R: { x: number; y: number }; score: number; seq: number; at: number };
        }) => {
            dof: Record<"panX" | "panY" | "verge" | "v_shift", number>;
            error?: Record<"panX" | "panY" | "verge" | "v_shift", number>;
            verdict?: string;
        };
        /** The thread name of node `id` where names hold `limit` characters. */
        function shortThreadName(id: string, limit: number): string;
        function pushFrame(id: string, frame: {
            deviceTimestamp: bigint;
            exposureUs?: number;
            width?: number;
            height?: number;
            texture?: boolean;
            shift?: number;
            buffer?: Uint8Array;
            originX?: number;
            originY?: number;
        }): boolean;
        function feedFrame(id: string, sourceFormat: string, fill: number): boolean;
        function undistortStall(id: string, ms: number): boolean;
        /** Keeps the homography of the last `capacity` frames of an undistort brick. */
        function traceUndistort(id: string, capacity: number): boolean;
        /** Takes the kept homographies: the pose behind a pose-linked one, `h` null when the frame passed through.
         *  `stampNs` is the frame's timestamp, `hostNs` the middle of its exposure the pose was read at,
         *  `exposed` whether a firmware exposure window gave it. */
        function undistortTrace(id: string): {
            stampNs: bigint;
            hostNs: bigint;
            exposed: boolean;
            source: "none" | "pose" | "ring";
            controllerUs: number | null;
            volts: { x: number; y: number } | null;
            h: number[] | null;
        }[] | null;
        function __paramRingSelfTest(): boolean;
        function __clockCalSelfTest(): unknown;
        function __fireClockMetricsTest(serial: string): unknown;
    }

    export namespace Recorder {
        /** Cumulative per-stream counters (recorder-node StreamCounters shape:
         *  written + dropped == ingested; the three causes add up to dropped). */
        interface StreamCounters {
            ingested: number;
            dropped: number;
            droppedQueue: number;
            droppedRing: number;
            /** Lost before the tap by a producer that reports it (compress). */
            droppedUpstream: number;
            written: number;
            bytes: number;
        }
        /** A per-frame write notice (extras dispatch), drained by the
         *  host's low-rate poll and correlated by stream+seq. */
        interface FrameNotice {
            stream: string;
            seq: number;
            logTimeNs: bigint;
            tNs: bigint;
        }
        interface CreateOptions {
            id: string;
            filePath: string;
            chunkBytes: number;
            maxQueuedFrames: number;
            profile: string;
            library: string;
            sessionMetaName: string;
            wideCameraMetaName: string;
            finalizeMetaName: string;
            session: Record<string, string>;
            cameraMatrix?: Record<string, string>;
            rawFrameSchemaName: string;
            rawFrameSchemaData: string;
            descriptorSchemaName: string;
            descriptorSchemaData: string;
            telemetrySchemaName: string;
            telemetrySchemaData: string;
            schemaEncoding: string;
            rawFrameEncoding: string;
            descriptorEncoding: string;
            telemetryEncoding: string;
            telemetryTopic: string;
            /** Joins the controller's exposure records with the frames of the
             *  streams of `L` and `R` as they are written, one JSON record per
             *  eye on `topic`; the calibration a record first names goes to
             *  `calibrationTopic`. `namedVisits`: a visit's target is the name it
             *  was given, else none; without it, its ID. */
            exposures?: { topic: string; calibrationTopic: string; L?: string; R?: string; namedVisits?: boolean };
        }
        /** Open the container (session/wide-camera metadata + telemetry channel
         *  written up front), spawn the writer thread. Returns the handle. */
        function create(opts: CreateOptions): number;
        /** Tap `pipeId`'s publisher, record it as channel `name`. `metadata` is
         *  copied VERBATIM into the MCAP channel.
         *  Throws on unknown pipe / duplicate live name / after finalize. */
        function addStream(
            handle: number,
            name: string,
            pipeId: string,
            metadata: Record<string, string>,
            wantsExtras: boolean,
        ): void;
        /** Detach the tap; queued frames still write; the channel stays. */
        function removeStream(handle: number, name: string): void;
        function addDataStream(handle: number, name: string): void;
        function removeDataStream(handle: number, name: string): void;
        function postData(handle: number, name: string, payloadJson: string): void;
        /** Telemetry extras: one doc on the telemetry channel with the
         *  OWNING frame's seq + container-axis logTime. */
        function appendTelemetry(
            handle: number,
            seq: number,
            logTimeNs: bigint,
            payloadJson: string,
        ): void;
        /** The IN port `Motion.linkRecords` feeds. */
        function exposuresIn(handle: number): unknown;
        function nameVisit(handle: number, visitId: number, target: string): void;
        /** The document of a calibration; an empty one is never written. */
        function setCalibration(handle: number, id: string, json: string): void;
        /** Writes the exposures still waiting for a frame and takes no more. */
        function finishExposures(handle: number): void;
        /** What went wrong with the exposures since the last call. */
        function takeExposureNotes(handle: number): string[];
        function takeNotices(handle: number): FrameNotice[];
        function stats(handle: number): Record<string, StreamCounters>;
        /** The writer thread's profiling metric block (same snapshot shape as
         *  every other native brick probe). */
        function probe(handle: number): unknown;
        /** How a recording ended: `ok`, `truncated` (aborted by the host) or
         *  `failed` (a write error; `reason` says which). */
        interface FinalizeResult {
            outcome: "ok" | "truncated" | "failed";
            reason?: string;
            messageCount: bigint;
            chunkCount: number;
            bytes: number;
        }
        /** Finalize: detach every tap, drain the queue snapshot, write the
         *  summary/footer. Resolves after the writer finished. */
        function finalize(handle: number, durationSec: number, exposureRecordsDropped?: number): Promise<FinalizeResult>;
        /** Crash-shape stop (no footer); unblocks a pending finalize. */
        function abort(handle: number): void;
        /** The write failure that stopped the recording, or null. A failed
         *  recorder admits nothing further. */
        function failure(handle: number): string | null;
        /** Abort if still running and free. Never blocks on a wedged writer. */
        function destroy(handle: number): void;
    }

    export * as Aravis from "core/Aravis";
    export * as Controller from "core/Controller";
    export * as Motion from "core/Motion";
    export * as Vision from "core/Vision";
    export * as Tracker from "core/Tracker";
    export * as Regression from "core/Regression";
    export * as Geometry from "core/Geometry";
    export * as Log from "core/Log";
    export * as Shm from "core/Shm";
    export * as Pipe from "core/Pipe";
    export * as Graph from "core/Graph";
}
