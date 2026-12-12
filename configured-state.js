// Fast env-only "is this configured?" check used by the host before loading the
// full plugin. Must read only env / non-runtime inputs. Forked from openclaw-twist.
export function hasCommsConfiguredState(params) {
  const env = params?.env ?? {};
  return (
    typeof env.TODOIST_API_TOKEN === "string" &&
    env.TODOIST_API_TOKEN.trim().length > 0 &&
    typeof env.COMMS_WORKSPACE_ID === "string" &&
    env.COMMS_WORKSPACE_ID.trim().length > 0
  );
}
