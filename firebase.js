// ============================================================
// firebase.js — Firebase initialization
// Replace the placeholder values with your actual Firebase config
// ============================================================

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getDatabase } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

// For Firebase JS SDK v7.20.0 and later, measurementId is optional
const firebaseConfig = {
    apiKey: "AIzaSyAuqyQeJ2m6s4Y7TuB0JRGW8xCSqLJdXlw",
    authDomain: "smart-traffic-management-1f390.firebaseapp.com",
    databaseURL: "https://smart-traffic-management-1f390-default-rtdb.firebaseio.com",
    projectId: "smart-traffic-management-1f390",
    storageBucket: "smart-traffic-management-1f390.firebasestorage.app",
    messagingSenderId: "321447860193",
    appId: "1:321447860193:web:55e48f4f9d77697bc8a4a0",
    measurementId: "G-JJQYDW74HP"
};

// Initialize Firebase
const app = initializeApp(firebaseConfig);

// Export Auth and Database instances
export const auth = getAuth(app);
export const db = getDatabase(app);

// Define Firebase rules
export const rules = {
    ".read": "auth != null",
    ".write": "auth != null"
};