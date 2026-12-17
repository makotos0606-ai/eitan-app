import { appCheckSiteKey } from './security-config.js?v=20261201-1';

const firebaseConfig = {
  apiKey: "AIzaSyDqasBs6ZLzkcylAX-cGfFfS4UirteIR0E",
  authDomain: "minoshinn-eigobu-2026.firebaseapp.com",
  projectId: "minoshinn-eigobu-2026",
  messagingSenderId: "975265918610",
  appId: "1:975265918610:web:3f5d0a2a064cb119f5c04b",
};

async function startApp() {
  if (!appCheckSiteKey) {
    document.getElementById('app').textContent = '公開準備中です。再開までお待ちください。';
    return;
  }

  const [appSdk, authSdk, firestore, appCheck] = await Promise.all([
    import('https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js'),
    import('https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js'),
    import('https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js'),
    import('https://www.gstatic.com/firebasejs/13.4.0/firebase-app-check.js'),
  ]);
  const firebase = appSdk.initializeApp(firebaseConfig);
  const check = appCheck.initializeAppCheck(firebase, {
    provider: new appCheck.ReCaptchaEnterpriseProvider(appCheckSiteKey),
    isTokenAutoRefreshEnabled: true,
  });

  const auth = authSdk.initializeAuth(firebase, {
    persistence: [authSdk.browserSessionPersistence, authSdk.inMemoryPersistence],
  });
  window.__auth = {
    auth,
    signInAnonymously: authSdk.signInAnonymously,
    signInWithEmailAndPassword: authSdk.signInWithEmailAndPassword,
    signOut: authSdk.signOut,
    async verifyAppConnection() {
      await appCheck.getToken(check);
    },
  };
  window.__db = firestore.initializeFirestore(firebase, { localCache: firestore.memoryLocalCache() });
  window.__firebase = firestore;
  await import('./app.js?v=20261218-3');
}

startApp().catch(() => {
  document.getElementById('app').textContent = 'アプリを起動できませんでした。通信状況を確認してください。';
});
