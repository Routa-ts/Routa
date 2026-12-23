import { createRouteRoot } from "@routa-ts/core";

// The packed declaration must read the consuming project's generated route map.
createRouteRoot("/reports");
// @ts-expect-error This path is absent from the generated route map.
createRouteRoot("/not-registered");
