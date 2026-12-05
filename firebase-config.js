/* Impostazioni del servizio Firebase per "Account e sincronizzazione" (vedi GUIDA-ACCOUNT.md).
   Si copiano da console.firebase.google.com → Impostazioni progetto → Le tue app → Configurazione SDK.
   Non sono segrete: dicono solo all'app quale progetto usare. La protezione dei dati è data
   dalle regole di sicurezza del database (ognuno legge e scrive solo i propri dati).
   Finché qui c'è null la sezione Account non compare e l'app funziona come prima. */
window.FB_CONFIG = null;
