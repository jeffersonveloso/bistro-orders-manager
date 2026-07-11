export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") {
    return;
  }

  const { startRuntimeProviderSyncReconciliationScheduler } = await import(
    "@/src/infrastructure/provider-sync-reconciliation-scheduler"
  );

  startRuntimeProviderSyncReconciliationScheduler();
}
