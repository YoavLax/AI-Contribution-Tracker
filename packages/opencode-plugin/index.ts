/**
 * AI Contribution Tracker - OpenCode plugin entry for both majors.
 *
 * One default export, the shape documented in OpenCode's migrate-v1 guide
 * ("Support V1 and V2 from one package"): OpenCode 1.x (>= 1.18.29) calls `server`,
 * OpenCode 2.x calls `setup`. Nothing else is exported: older 1.x loaders treat
 * every exported function as a plugin. OmO Native loads ./senpi.ts instead.
 */
import { server } from "./v1.ts";
import { setup } from "./v2.ts";

export default { id: "ai-contribution-tracker", server, setup };
