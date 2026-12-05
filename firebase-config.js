/* Impostazioni del servizio Firebase per "Account e sincronizzazione" (vedi GUIDA-ACCOUNT.md).
   Si copiano da console.firebase.google.com → Impostazioni progetto → Le tue app → Configurazione SDK.
   Non sono segrete: dicono solo all'app quale progetto usare. La protezione dei dati è data
   dalle regole di sicurezza del database (ognuno legge e scrive solo i propri dati).
   Se qui ci fosse null la sezione Account non comparirebbe e l'app funzionerebbe senza account. */
window.FB_CONFIG = {
  apiKey: 'AIzaSyAmtCJblhwWilb1wzf7VOnJJMArm3hytcw',
  authDomain: 'idraulico-app.firebaseapp.com',
  projectId: 'idraulico-app',
  storageBucket: 'idraulico-app.firebasestorage.app',
  messagingSenderId: '1062584656241',
  appId: '1:1062584656241:web:53fda042a085570b0c96d0'
};
