import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// client/ and shared/ run in the Paseo phone apps' JavaScript engine. In the Paseo 0.20.2 Android
// app, Array.prototype.toSorted is missing ("undefined is not a function" on the device);
// toReversed and toSpliced come from the same ES2023 proposal and are kept out with it.
const MISSING_ON_PHONE = /\.(toSorted|toReversed|toSpliced)\(/;

test("code that runs on phones avoids array methods the Android app lacks", () => {
  const root = join(import.meta.dir, "..");
  const hits = ["client", "shared"].flatMap((dir) =>
    readdirSync(join(root, dir))
      .filter((f) => /\.tsx?$/.test(f))
      .flatMap((f) =>
        readFileSync(join(root, dir, f), "utf8")
          .split("\n")
          .flatMap((line, i) => (MISSING_ON_PHONE.test(line) ? [`${dir}/${f}:${i + 1}`] : [])),
      ),
  );
  expect(hits).toEqual([]);
});
