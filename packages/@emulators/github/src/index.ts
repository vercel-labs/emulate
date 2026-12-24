import { nodeGitExecutor } from "./git-node.js";
import { createGitHubPlugin } from "./plugin.js";

/** The Node entry: the GitHub emulator with the git transport its REST API models. */
export * from "./plugin.js";
export { createGitHubPlugin };

export const githubPlugin = createGitHubPlugin(nodeGitExecutor);

export default githubPlugin;
