import { expect, it } from "vitest";
import type { StoredRecordInfo } from "@lib/orchestrator/contracts";
import { cameraNames, camerasByName } from "../src/components/camera-names";

const record = (subject: "L" | "C" | "rig", cameraSerial: number, bound = true) => ({ subject, cameraSerial, bound }) as StoredRecordInfo;
const names = cameraNames([record("L", 24061501), record("C", 24061502, false), record("rig", 0)]);

it("names a camera by the controller's bound records", () => {
  expect(camerasByName("3 dropped frames on camera/24061501", names)).toBe("3 dropped frames on Left Fovea");
  expect(camerasByName("Camera 24061502 did not open", names)).toBe("Camera 24061502 did not open");
});

it("takes the role that the report tells", () => {
  expect(camerasByName("Camera 24061503 (R) stopped sending pictures", new Map())).toBe("Right Fovea stopped sending pictures");
});
