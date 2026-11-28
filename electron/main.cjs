const { app, BrowserWindow, Menu } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { pathToFileURL } = require('node:url')
const { productName } = require('../package.json')
const { registerIpc } = require('./ipc.cjs')
const { configureNetworkProxy } = require('./http.cjs')
const { migrateWindowsUserData } = require('./user-data.cjs')

const isDevelopment = !app.isPackaged && process.argv.includes('--dev')
let mainWindow
const iconPath = path.join(__dirname, '../build/usage-meter.ico')

function isAllowedPage(url) {
  if (isDevelopment) return /^http:\/\/(127\.0\.0\.1|localhost):5173(?:\/|$)/.test(url)
  return url === pathToFileURL(path.resolve(__dirname, '../dist/index.html')).href
}

function createWindow() {
  const window = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 760,
    minHeight: 600,
    backgroundColor: '#0b0e13',
    title: productName,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })
  window.removeMenu()

  window.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedPage(url)) event.preventDefault()
  })
  window.webContents.on('will-redirect', (event, url) => {
    if (!isAllowedPage(url)) event.preventDefault()
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow = window

  if (isDevelopment) {
    window.loadURL('http://127.0.0.1:5173')
  } else {
    window.loadFile(path.join(__dirname, '../dist/index.html'))
  }
}

if (process.platform === 'win32') {
  // Do this before Electron initializes SafeStorage and its profile key.
  migrateWindowsUserData(app.getPath('appData'), app.getPath('userData'), productName)
  // Match the AppUserModelID assigned to shortcuts by the installer.
  app.setAppUserModelId('com.fukakiato.codexusage')
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null)
  try {
    await configureNetworkProxy()
  } catch (error) {
    console.warn('Unable to configure the Electron network proxy:', error.message)
  }
  createWindow()
  registerIpc(() => mainWindow)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  require('./auth.cjs').cancelSubscriptionLogin()
  require('./local-usage.cjs').closeScanner()
})
