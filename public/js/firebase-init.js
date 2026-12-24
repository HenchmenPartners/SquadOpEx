import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";

const firebaseConfig = {
  apiKey: "AIzaSyAKlhDtGzxaq0UeJ2nSoJUtkpiFjV5tDoY",
  authDomain: "squadopex-5c5f4.firebaseapp.com",
  projectId: "squadopex-5c5f4",
  storageBucket: "squadopex-5c5f4.firebasestorage.app",
  messagingSenderId: "588337882692",
  appId: "1:588337882692:web:8c07be8b94b14a83243e11",
  measurementId: "G-ZF8JKF26R1",
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);
