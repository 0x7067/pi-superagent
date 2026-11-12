import { createNimbusHandler } from "@nimbus-sh/sdk/worker";
import { defineNimbusConfig } from "@nimbus-sh/config";

export * from "@nimbus-sh/sdk/entrypoints";

const nimbusConfig = defineNimbusConfig({
  sandboxes: {
    default: {
      root: "/home/user",
      runtimes: {
        preinstall: [],
        onDemand: true,
        allow: ["node", "bun", "npm", "git", "python", "ruby", "clang", "shell"],
      },
      tools: { namespace: "sandbox", kind: "sandbox" },
    },
  },
});

export default createNimbusHandler({
  sdk: {
    remote: true,
    config: nimbusConfig,
  },
});
