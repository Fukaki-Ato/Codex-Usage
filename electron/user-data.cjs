const fs = require('node:fs')
const path = require('node:path')

function migrateWindowsUserData(appData, userData, productName) {
  // Respect a custom profile and keep any already-initialized destination intact.
  if (path.resolve(userData).toLowerCase() !== path.resolve(appData, productName).toLowerCase()) return
  if (fs.lstatSync(userData, { throwIfNoEntry: false })) return

  const legacyPaths = ['Codex Usage Details', 'codex-usage-details']
    .map((name) => path.join(appData, name))
    .filter((directory) => fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory())
  const legacyData = legacyPaths.find((directory) => fs.existsSync(path.join(directory, 'accounts.json'))) ?? legacyPaths[0]
  // Move the profile as a unit so the encrypted account store and Local State key stay together.
  if (legacyData) fs.renameSync(legacyData, userData)
}

module.exports = { migrateWindowsUserData }
