import { createRouta } from "@routa-ts/core";
import { loadEnv } from "./env.js";

export default createRouta({ env: loadEnv });
