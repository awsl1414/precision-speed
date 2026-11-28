module.exports.main = async (event, context) => {
  const enteredAtMs = Date.now()
  const { main } = await import('./maintenance.mjs')
  return main(event, context, enteredAtMs)
}
