import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The bucket policy that lets one site's pages reach their stored objects. */
export function storageCors(site) {
  const { origin, protocol } = new URL(site);
  if (protocol !== "https:" && protocol !== "http:") {
    throw new Error("The site address must start with https://");
  }
  return {
    CORSRules: [
      {
        AllowedOrigins: [origin],
        AllowedMethods: ["GET", "HEAD", "PUT"],
        AllowedHeaders: ["content-type", "range", "x-amz-checksum-sha256"],
        ExposeHeaders: [
          "ETag",
          "Content-Length",
          "Content-Range",
          "x-amz-checksum-sha256",
        ],
        MaxAgeSeconds: 3600,
      },
    ],
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  if (!process.argv[2]) {
    console.error(
      "Usage: node scripts/storage-cors.mjs https://your-aeralyth.example",
    );
    process.exit(1);
  }
  console.log(JSON.stringify(storageCors(process.argv[2]), null, 2));
}
