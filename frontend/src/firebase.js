import { initializeApp } from "firebase/app";
import { getAuth } from "firebase/auth";

// Config for the "Gather" web app in the gather-0 project. These values
// identify the project and are public by design (not secrets).
const app = initializeApp({
  apiKey: "AIzaSyD2fstwNuY93TL-5QIgQ2NjlNkmiEhtWrE",
  authDomain: "gather-0.firebaseapp.com",
  projectId: "gather-0",
  storageBucket: "gather-0.firebasestorage.app",
  messagingSenderId: "452707439741",
  appId: "1:452707439741:web:675bbcb8231f319042cd14",
});

// Only Auth is used here. Firestore rules block browsers, so all data goes
// through the backend API (see api.js).
export const auth = getAuth(app);
