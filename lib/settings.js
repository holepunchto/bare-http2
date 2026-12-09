const { SETTINGS_MAP, SETTINGS_ENABLE_PUSH } = require('./constants')

const NAMES = new Map(Object.entries(SETTINGS_MAP).map(([name, id]) => [id, name]))

// Known settings as the [id, value] pairs they are sent as.
exports.toEntries = function toEntries(settings) {
  const entries = []

  for (const name of Object.keys(settings)) {
    const id = SETTINGS_MAP[name]
    if (id === undefined) continue

    const value = settings[name]

    entries.push([id, typeof value === 'boolean' ? (value ? 1 : 0) : value])
  }

  return entries
}

exports.fromEntries = function fromEntries(entries) {
  const settings = {}

  for (const [id, value] of entries) {
    const name = NAMES.get(id)
    if (name === undefined) continue

    settings[name] = id === SETTINGS_ENABLE_PUSH ? value !== 0 : value
  }

  return settings
}
