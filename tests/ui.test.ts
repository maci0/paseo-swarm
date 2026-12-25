import { expect, test } from "bun:test";
import { join } from "node:path";

// Its own process: other test files replace the shared "react" module with
// hook stubs, and these cases need the real one.
test("rendered client screens (tests/ui-cases.ts)", async () => {
  const proc = Bun.spawn([process.execPath, "test", "./tests/ui-cases.ts"], {
    cwd: join(import.meta.dir, ".."),
    stdout: "ignore",
    stderr: "pipe",
    timeout: 30_000,
  });
  const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  expect(code, err).toBe(0);
}, 40_000);
