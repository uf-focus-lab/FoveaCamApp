// The banner of a session's failure: the reason, and a retry only where the opening can run again.

import { expect, it, vi } from "vitest";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";

const status = vi.hoisted(() => ({ error: null as string | null, progress: null, reopen: false }));
vi.mock("@lib/orchestrator/client", () => ({ useSessionStatus: () => status, reopenSession: () => {} }));

vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

import SessionStatus from "@src/components/SessionStatus.vue";

const render = () => renderToString(createSSRApp({ render: () => h(SessionStatus, { name: "kit" }) }));

it("offers a retry beside the reason of a failed opening alone", async () => {
  Object.assign(status, { error: null, reopen: true });
  expect(await render()).not.toContain("button");
  Object.assign(status, { error: "no lens", reopen: false });
  expect(await render()).toContain("no lens");
  expect(await render()).not.toContain('title="Retry"');
  Object.assign(status, { reopen: true });
  const html = await render();
  expect(html).toContain('title="Retry"');
  expect(html.match(/<button/g)).toHaveLength(2);
});
