'use strict';
// Prepares the generated Capacitor Android project: brand icon, cleartext for a
// self-hosted server, release signing. Safe to run more than once.
// Needs `npx cap add android` to have been run first.
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');

const AND = path.join(__dirname, 'android');
if (!fs.existsSync(AND)) {
  console.error('android/ not found — run: npx cap add android');
  process.exit(1);
}

function edit(file, fn) {
  const p = path.join(AND, file);
  const before = fs.readFileSync(p, 'utf8');
  const after = fn(before);
  if (after !== before) { fs.writeFileSync(p, after); console.log('patched ' + file); }
}

edit('app/src/main/AndroidManifest.xml', (s) => s.includes('usesCleartextTraffic') ? s
  : s.replace('android:supportsRtl="true"',
    'android:supportsRtl="true"\n        android:usesCleartextTraffic="true"\n        android:hardwareAccelerated="true"'));

edit('app/build.gradle', (s) => {
  if (s.includes('ANDROID_KEYSTORE_PATH')) return s;
  return s.replace(/    buildTypes \{\n        release \{[\s\S]*?\n        \}\n    \}/, `    signingConfigs {
        if (System.getenv("ANDROID_KEYSTORE_PATH")) {
            release {
                storeFile file(System.getenv("ANDROID_KEYSTORE_PATH"))
                storePassword System.getenv("ANDROID_KEYSTORE_PASS")
                keyAlias System.getenv("ANDROID_KEY_ALIAS")
                keyPassword System.getenv("ANDROID_KEY_PASS")
            }
        }
    }
    buildTypes {
        release {
            minifyEnabled false
            proguardFiles getDefaultProguardFile('proguard-android.txt'), 'proguard-rules.pro'
            if (System.getenv("ANDROID_KEYSTORE_PATH")) { signingConfig signingConfigs.release }
        }
    }`).replace('versionName "1.0"', 'versionName "1.0.0"');
});

// launcher icons and splash
require('./make-icons.js');

// signing key (kept out of git)
const dir = path.join(__dirname, 'keystore');
const jks = path.join(dir, 'fantasy.jks');
if (!fs.existsSync(jks)) {
  fs.mkdirSync(dir, { recursive: true });
  const pass = process.env.ANDROID_KEYSTORE_PASS || 'FantasyDuel2026!';
  execSync(`keytool -genkeypair -keystore "${jks}" -alias fantasy -keyalg RSA -keysize 2048 -validity 10950 ` +
    `-storepass "${pass}" -keypass "${pass}" -dname "CN=Fantasy Duel, OU=Mobile, O=Fantasy, L=Riyadh, C=SA"`,
    { stdio: 'ignore' });
  console.log('created signing key at android-app/keystore/fantasy.jks — keep it safe');
}
console.log('android project ready');
