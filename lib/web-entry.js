// DSH skips subpaths in Web discovery. Only the in-memory Loader root needs the file URL.
export async function* mountWeb(loader, component) {
  const name = new URL(`../ui/${component}/index.js`, import.meta.url).href
  const id = await loader.create({ name })
  const entry = loader.resolve(id)
  // Register rollback before checking startup; root teardown may also remove the entry.
  yield async () => {
    if (loader.store[id] !== entry) return
    const disposal = entry.fiber?.dispose()
    loader.remove(id)
    await disposal
  }
  if (!entry.fiber) throw new Error(`issue-fixes-${component}: could not load Web entry`)
  await entry.fiber.await()
}
