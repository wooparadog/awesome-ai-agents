// Backstop for alarms, and the only trigger for idle workspaces: finishes taking
// over D1's evidence, applies a new price catalog and expires old evidence.
export async function maintainUsage(env: Env): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT id,revision,usage_reset_at AS reset_at FROM workspaces LIMIT 32",
  ).all<{ id: string; revision: number; reset_at: number }>();
  for (const workspace of results) {
    try {
      await env.SUBSCRIPTIONS.getByName(workspace.id).maintainUsage(workspace);
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: "usage_maintenance_retry",
          workspace: workspace.id,
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
}
