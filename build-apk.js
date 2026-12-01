'use strict';
// Builds the Android APK: copies the web app into the Capacitor shell and runs Gradle.
// Needs JDK 17 and the Android SDK (ANDROID_HOME), plus `npm install` in android-app.
// Run: node build-apk.js
const { execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const app = path.join(root, 'android-app');
const www = path.join(app, 'www');

function run(cmd, cwd) {
  console.log('$ ' + cmd);
  execSync(cmd, { cwd, stdio: 'inherit', env: process.env });
}

fs.rmSync(www, { recursive: true, force: true });
fs.mkdirSync(www, { recursive: true });
for (const f of ['index.html', 'manifest.webmanifest', 'sw.js', 'icon-192.png', 'icon-512.png']) {
  fs.copyFileSync(path.join(root, 'public', f), path.join(www, f));
}

if (!fs.existsSync(path.join(app, 'android'))) {
  run('npm install --no-audit --no-fund', app);
  run('npx cap add android', app);
}
run('node setup-android.js', app);
run('npx cap sync android', app);

const gradle = path.join(app, 'android');
const keystore = path.join(app, 'keystore', 'fantasy.jks');
const env = { ...process.env };
if (fs.existsSync(keystore) && !env.ANDROID_KEYSTORE_PATH) {
  env.ANDROID_KEYSTORE_PATH = keystore;
  env.ANDROID_KEY_ALIAS = 'fantasy';
  env.ANDROID_KEYSTORE_PASS = env.ANDROID_KEYSTORE_PASS || 'FantasyDuel2026!';
  env.ANDROID_KEY_PASS = env.ANDROID_KEY_PASS || env.ANDROID_KEYSTORE_PASS;
}
execSync('chmod +x ./gradlew && ./gradlew assembleRelease --no-daemon', { cwd: gradle, stdio: 'inherit', env });

const apk = path.join(gradle, 'app/build/outputs/apk/release/app-release.apk');
const out = path.join(root, 'FantasyDuel.apk');
fs.copyFileSync(apk, out);
fs.copyFileSync(apk, path.join(root, 'public', 'fantasy-duel.apk'));
console.log('\nAPK ready: ' + out + ' (' + (fs.statSync(out).size / 1048576).toFixed(1) + ' MB)');
