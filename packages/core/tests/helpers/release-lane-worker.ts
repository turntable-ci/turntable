// The release lane as its own process for the split-deploy test (#352): `serveRelease` exactly as
// `serve --roles release` runs it, with only the forge replaced by a stand-in (the real one asks
// api.github.com). Its database is the release role's URL in TURNTABLE_DATABASE_URL, its bytes
// come from TURNTABLE_RELEASE_ARTIFACT_URL, and it holds the lane's key from its own environment.
import { serveRelease, signingWiring } from "../../src/release/serve";

const sha = process.env.TT_STUB_TAG_SHA ?? "";
const lane = await serveRelease(
  { "data-dir": process.env.TT_LANE_DATA_DIR ?? "" },
  signingWiring,
  process.env,
  {
    forge: {
      async tagCommit() {
        return { found: true, sha };
      },
    },
  },
);
console.log("worker: lane started");
const stop = () => {
  lane.stop();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
