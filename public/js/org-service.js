import { db } from "./firebase-init.js";
import {
  doc,
  getDoc,
  collection,
  writeBatch,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";

export async function ensureFreeOrg(user) {
  if (!user?.uid) {
    throw new Error("Missing authenticated user.");
  }

  const userRef = doc(db, "users", user.uid);
  const userSnap = await getDoc(userRef);

  if (userSnap.exists()) {
    const existingOrgId = userSnap.data()?.defaultOrgId;
    if (existingOrgId) {
      return existingOrgId;
    }
  }

  const orgRef = doc(collection(db, "organizations"));
  const email = user.email || "coach@example.com";
  const programName = `${email.split("@")[0]}'s Program`;
  const batch = writeBatch(db);

  batch.set(orgRef, {
    name: programName,
    ownerUid: user.uid,
    tier: "free",
    status: "active",
    maxTeams: 1,
    maxSeats: 1,
    createdAt: serverTimestamp(),
  });

  batch.set(doc(db, "organizations", orgRef.id, "members", user.uid), {
    role: "owner",
    email,
    joinedAt: serverTimestamp(),
  });

  batch.set(
    userRef,
    {
      email,
      defaultOrgId: orgRef.id,
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );

  await batch.commit();
  return orgRef.id;
}
