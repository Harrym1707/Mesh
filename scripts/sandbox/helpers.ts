/**
 * A `helpers:<model id>` path: the plain pass-through, with Claude Code told to
 * run its helper agents on another model. The main conversation stays on the
 * model the run asks for. Nothing of MESH's is in the way: this asks what the
 * change of model is worth, and what it breaks, before anything is built to
 * make it.
 *
 * Claude Code reads the first setting as the helpers' default and the second
 * as "even when the main agent names a model for a helper itself".
 */
const HELPERS_PREFIX = "helpers:";

export const isHelpersPath = (path: string): path is `helpers:${string}` => path.startsWith(HELPERS_PREFIX);

/** The model a path's helpers run on. Throws on a name that is not a Claude model id. */
export function helpersModel(path: string): string {
  const model = path.slice(HELPERS_PREFIX.length);
  if (!/^claude-[a-z0-9][a-z0-9.-]*$/.test(model)) throw new Error(`${path} needs a Claude model id after "${HELPERS_PREFIX}", such as helpers:claude-sonnet-5-5.`);
  return model;
}

export const helpersEnv = (path: string): Record<string, string> => ({
  CLAUDE_CODE_SUBAGENT_MODEL: helpersModel(path),
  CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
});
