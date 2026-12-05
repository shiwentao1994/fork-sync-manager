import { register } from "node:module";

// Register the custom resolver before Node loads the test files. This keeps
// production code on the real Cloudflare module while unit tests use a shim.
register("./cloudflare-workers-loader.mjs", import.meta.url);
