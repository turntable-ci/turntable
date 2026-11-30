// The fake bucket as its own process, so a test can measure the memory of the process that
// uploads to it. Prints `{"endpoint":...}` once, then one JSON line per finished multipart upload.
import { startFakeS3 } from "./fake-s3";

const s3 = startFakeS3({
  digestOnly: true,
  onMultipart: (key, m) => console.log(JSON.stringify({ key, ...m })),
});
console.log(JSON.stringify({ endpoint: s3.endpoint, host: s3.host, bucket: s3.bucket }));
