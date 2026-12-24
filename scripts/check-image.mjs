#!/usr/bin/env node
/**
 * Starts a built Docker image and checks that it works, before users get it:
 *
 *   node scripts/check-image.mjs --image <image> --previous <image>
 *     [--platform linux/amd64] [--previous-platform linux/amd64]
 *
 * The image runs once on an empty data volume and once on one that the
 * previous release's image created and added an account to. Each run must answer
 * the sign-in status request and then stop cleanly; otherwise its server log is
 * printed. The first run must also load the image decoder and read every format
 * covers come in, because the server itself starts without it. Uses only
 * Node.js built-ins and the docker command.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { parseArgs, promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Covers the first start on an emulated or busy machine, not just a fast one. */
const ANSWER_TIMEOUT_SECONDS = 120;

/** Every container and volume this run creates starts with this. */
const PREFIX = `h-tosho-image-check-${randomBytes(4).toString("hex")}`;

/** Docker sends the server's log to both output streams. */
async function docker(...args) {
  const { stdout, stderr } = await execFileAsync("docker", args, {
    maxBuffer: 64 * 1024 * 1024,
  });
  return args[0] === "logs" ? stdout + stderr : stdout.trim();
}

/** Request a path from inside the container, which has no network to publish a port on. */
async function request(container, path, expectedStatus, ...curlArgs) {
  const response = await docker(
    "exec",
    container,
    "curl",
    "--silent",
    "--show-error",
    "--write-out",
    "\n%{http_code}",
    "--max-time",
    "10",
    ...curlArgs,
    `http://127.0.0.1:8787${path}`
  );
  const separator = response.lastIndexOf("\n");
  const status = response.slice(separator + 1);
  const body = response.slice(0, separator);
  if (status !== String(expectedStatus))
    throw new Error(`${path} returned HTTP ${status}: ${body}`);
  return JSON.parse(body);
}

/** Wait for the sign-in status and check whether it reports an account. */
async function checkSignInStatus(container, hasAccount) {
  const status = await request(
    container,
    "/api/auth/status",
    200,
    "--retry",
    String(ANSWER_TIMEOUT_SECONDS),
    "--retry-delay",
    "1",
    "--retry-max-time",
    String(ANSWER_TIMEOUT_SECONDS),
    "--retry-connrefused"
  );
  if (status.setupRequired !== !hasAccount)
    throw new Error(
      `expected setupRequired=${!hasAccount}, got ${JSON.stringify(status)}`
    );
}

/**
 * Load `sharp` as the server does, from its folder, and read back a generated
 * picture in each format.
 */
const DECODER_CHECK = `
  import sharp from "sharp";
  const create = { width: 64, height: 48, channels: 3, background: "teal" };
  for (const format of ["jpeg", "png", "webp", "avif", "gif"]) {
    const encoded = await sharp({ create }).toFormat(format).toBuffer();
    const { info } = await sharp(encoded).raw().toBuffer({ resolveWithObject: true });
    if (info.width !== 64 || info.height !== 48)
      throw new Error("sharp misread a " + format + " picture");
  }
  console.log("sharp " + sharp.versions.sharp + ", libvips " + sharp.versions.vips);
`;
async function checkImageDecoder(container) {
  const versions = await docker(
    "exec",
    container,
    "node",
    "--input-type=module",
    "--eval",
    DECODER_CHECK
  );
  console.log(`[check-image] image decoder: ${versions}`);
}

/** Start an image on a data volume, use it, and check that it stops cleanly. */
async function runImage({ name, image, platform, volume, use }) {
  const container = `${PREFIX}-${name}`;
  const startedAt = Date.now();
  try {
    await docker(
      "run",
      "--detach",
      "--pull=never",
      "--name",
      container,
      "--platform",
      platform,
      // Loopback only: nothing the server does can reach another machine.
      "--network",
      "none",
      "--env",
      "DO_NOT_TRACK=1",
      "--env",
      "HOST=0.0.0.0",
      "--mount",
      `type=volume,source=${volume},target=/data,volume-nocopy`,
      image
    );
    await use(container);
    // Docker kills a server that takes longer than its default 10 seconds.
    await docker("stop", container);
    const exitCode = await docker(
      "inspect",
      "--format",
      "{{.State.ExitCode}}",
      container
    );
    if (exitCode !== "0")
      throw new Error(`it did not stop cleanly (exit code ${exitCode})`);
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(`[check-image] ${name}: passed in ${seconds}s (${image})`);
  } catch (error) {
    const log = await docker("logs", container).catch(() => "");
    console.error(
      `----- server log: ${name} -----\n${log.trim() || "(empty)"}\n` +
        `----- end of server log: ${name} -----`
    );
    throw new Error(
      `${name} (${image}, ${platform}): ${error.message.trim()}`,
      { cause: error }
    );
  } finally {
    await docker("rm", "--force", container).catch(() => {});
  }
}

async function withVolume(name, use) {
  const volume = `${PREFIX}-${name}`;
  await docker("volume", "create", volume);
  try {
    await use(volume);
  } finally {
    await docker("volume", "rm", volume).catch(() => {
      console.warn(`[check-image] could not remove the volume ${volume}`);
    });
  }
}

const checkNewInstall = ({ image, platform }) =>
  withVolume("new-install", (volume) =>
    runImage({
      name: "new-install",
      image,
      platform,
      volume,
      use: async (container) => {
        await checkSignInStatus(container, false);
        await checkImageDecoder(container);
      },
    })
  );

const checkUpgrade = ({ image, platform, previous, previousPlatform }) =>
  withVolume("upgrade", async (volume) => {
    await runImage({
      name: "previous-release",
      image: previous,
      platform: previousPlatform,
      volume,
      use: async (container) => {
        await checkSignInStatus(container, false);
        const account = await request(
          container,
          "/api/auth/setup",
          201,
          "--header",
          "X-H-Tosho-Web-App: 1",
          "--json",
          JSON.stringify({
            username: "image-check",
            password: randomBytes(16).toString("hex"),
          })
        );
        if (account.authenticated !== true)
          throw new Error(
            "the previous release did not sign in the new account"
          );
      },
    });
    await runImage({
      name: "upgrade",
      image,
      platform,
      volume,
      use: (container) => checkSignInStatus(container, true),
    });
  });

const { values } = parseArgs({
  options: {
    image: { type: "string" },
    previous: { type: "string" },
    platform: { type: "string", default: "linux/amd64" },
    // The previous release may not have been published for `platform`.
    "previous-platform": { type: "string" },
  },
});
if (!values.image || !values.previous) {
  console.error(
    "Usage: node scripts/check-image.mjs --image <image> --previous <image> [--platform linux/amd64] [--previous-platform linux/amd64]"
  );
  process.exit(1);
}
const options = {
  image: values.image,
  previous: values.previous,
  platform: values.platform,
  previousPlatform: values["previous-platform"] ?? values.platform,
};
// Both run to the end, so one failure doesn't hide the other.
const results = await Promise.allSettled([
  checkNewInstall(options),
  checkUpgrade(options),
]);
for (const result of results) {
  if (result.status === "fulfilled") continue;
  console.error(`[check-image] FAILED: ${result.reason.message}`);
  process.exitCode = 1;
}
