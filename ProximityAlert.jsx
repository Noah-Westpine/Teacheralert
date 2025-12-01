import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { initializeApp } from 'firebase/app';
import { getAuth, signInAnonymously, signInWithCustomToken, onAuthStateChanged } from 'firebase/auth';
import { getFirestore, doc, setDoc, onSnapshot, collection, serverTimestamp, addDoc, deleteDoc, query, where, getDoc } from 'firebase/firestore';

// --- Global Variable Access (MANDATORY) ---
const appId = typeof __app_id !== 'undefined' ? __app_id : 'default-app-id';
const firebaseConfig = typeof __firebase_config !== 'undefined' ? JSON.parse(__firebase_config) : {};
const initialAuthToken = typeof __initial_auth_token !== 'undefined' ? __initial_auth_token : null;

// The available zones in our simulated building
const AVAILABLE_ZONES = [
  "900's", "800's", "700 Science", "600's", "500's",
  "700's", "400's", "300's", "Hallway"
];

const App = () => {
  const [db, setDb] = useState(null);
  const [auth, setAuth] = useState(null);
  const [userId, setUserId] = useState(null);
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [currentZone, setCurrentZone] = useState(AVAILABLE_ZONES[0]);
  const [userLocations, setUserLocations] = useState([]);
  
  // Control whether user is broadcasting their location
  const [isBroadcasting, setIsBroadcasting] = useState(true);
  
  // State for Passive Alerts (Tracking specific users)
  const [passiveAlert, setPassiveAlert] = useState(null);
  // targetUserIds is now persistent via Firestore
  const [targetUserIds, setTargetUserIds] = useState([]);
  
  // State for Active Alerts (Broadcasted messages)
  const [broadcastAlerts, setBroadcastAlerts] = useState([]);
  const [alertMessage, setAlertMessage] = useState('');

  const [loading, setLoading] = useState(true);

  // 1. Initialize Firebase and Auth
  useEffect(() => {
    try {
      if (!firebaseConfig.apiKey) {
        console.error("Firebase config is missing. Cannot initialize app.");
        setLoading(false);
        return;
      }
      
      const app = initializeApp(firebaseConfig);
      const firestoreDb = getFirestore(app);
      const firebaseAuth = getAuth(app);
      
      setDb(firestoreDb);
      setAuth(firebaseAuth);

      const unsubscribe = onAuthStateChanged(firebaseAuth, async (user) => {
        if (!user) {
          try {
            if (initialAuthToken) {
              await signInWithCustomToken(firebaseAuth, initialAuthToken);
            } else {
              await signInAnonymously(firebaseAuth);
            }
          } catch (error) {
            console.error("Authentication failed:", error);
            // Fallback: Use a random ID if sign-in fails, but data won't persist per user.
            setUserId(crypto.randomUUID()); 
          }
        }
        setUserId(firebaseAuth.currentUser?.uid || crypto.randomUUID());
        setIsAuthReady(true);
        setLoading(false);
      });

      return () => unsubscribe();
    } catch (e) {
      console.error("Error during Firebase initialization:", e);
      setLoading(false);
    }
  }, []);

  // Public data paths
  const getPresenceCollectionPath = useCallback(() => {
    return `artifacts/${appId}/public/data/building_presence`;
  }, []);
  
  const getAlertsCollectionPath = useCallback(() => {
    return `artifacts/${appId}/public/data/broadcast_alerts`;
  }, []);

  // Private user settings path
  const getPrivateUserDocRef = useCallback(() => {
    if (!db || !userId) return null;
    // Private path: /artifacts/{appId}/users/{userId}/settings/config
    return doc(db, `artifacts/${appId}/users/${userId}/settings`, 'config');
  }, [db, userId]);
  
  // Function to delete the user's presence document
  const deleteUserPresence = useCallback(async () => {
    if (!db || !userId) return;
    try {
      await deleteDoc(doc(db, getPresenceCollectionPath(), userId));
    } catch (e) {
      console.error("Error deleting user presence:", e);
    }
  }, [db, userId, getPresenceCollectionPath]);
  
  // 2. Function to Update User's Zone in Firestore (Only runs if broadcasting)
  const updateZoneInFirestore = useCallback(async (newZone) => {
    if (!db || !userId || !isBroadcasting) return; // Guard clause for Invisible Mode

    try {
      const docRef = doc(db, getPresenceCollectionPath(), userId);
      await setDoc(docRef, {
        userId: userId,
        zone: newZone,
        timestamp: serverTimestamp(),
      }, { merge: true });
      setCurrentZone(newZone);
    } catch (e) {
      console.error("Error setting user zone:", e);
    }
  }, [db, userId, getPresenceCollectionPath, isBroadcasting]);

  // Effect to handle initial zone and the toggle state change
  useEffect(() => {
    if (!isAuthReady || !userId) return;

    if (isBroadcasting) {
      // If we are turning broadcasting ON, update the location
      updateZoneInFirestore(currentZone);
    } else {
      // If we are turning broadcasting OFF, delete the location record
      deleteUserPresence();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthReady, userId, isBroadcasting, updateZoneInFirestore, deleteUserPresence]);

  // 3. Load Persistent Target Users on Auth Ready
  useEffect(() => {
    const userDocRef = getPrivateUserDocRef();
    if (!userDocRef) return;

    // Use onSnapshot to listen for real-time updates to the config document
    // and load the target list on startup.
    const unsubscribe = onSnapshot(userDocRef, (docSnap) => {
      if (docSnap.exists()) {
        const data = docSnap.data();
        if (Array.isArray(data.targetUserIds)) {
          setTargetUserIds(data.targetUserIds);
        }
      } else {
        // Create the document if it doesn't exist
        setDoc(userDocRef, { targetUserIds: [] }, { merge: true }).catch(e => console.error("Error creating user config:", e));
      }
    }, (error) => {
      console.error("Error fetching user config:", error);
    });

    return () => unsubscribe();
  }, [getPrivateUserDocRef]);


  // 4. Real-time Listener for ALL User Locations (Presence Data)
  useEffect(() => {
    if (!db || !isAuthReady || !userId) return;

    const collectionRef = collection(db, getPresenceCollectionPath());
    
    const unsubscribe = onSnapshot(collectionRef, (snapshot) => {
      const updatedLocations = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      }));
      setUserLocations(updatedLocations);
    }, (error) => {
      console.error("Error fetching user locations:", error);
    });

    return () => unsubscribe();
  }, [db, isAuthReady, userId, getPresenceCollectionPath]);
  
  // 5. Real-time Listener for Broadcast Alerts
  useEffect(() => {
    if (!db || !isAuthReady || !userId || !currentZone) return;

    const alertsCollectionRef = collection(db, getAlertsCollectionPath());
    
    // Query to only listen for alerts targeted at the current zone
    const alertsQuery = query(alertsCollectionRef, where("zone", "==", currentZone));
    
    const unsubscribe = onSnapshot(alertsQuery, (snapshot) => {
      const activeAlerts = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      }));
      setBroadcastAlerts(activeAlerts);
    }, (error) => {
      console.error("Error fetching broadcast alerts:", error);
    });

    return () => unsubscribe();
  }, [db, isAuthReady, userId, currentZone, getAlertsCollectionPath]);

  // 6. Passive Proximity Alert Logic
  useEffect(() => {
    if (!userId || !currentZone || targetUserIds.length === 0) {
      setPassiveAlert(null);
      return;
    }

    const nearbyTargetUsers = userLocations.filter(location => 
      location.id !== userId && 
      location.zone === currentZone &&
      targetUserIds.includes(location.id)
    );

    if (nearbyTargetUsers.length > 0) {
      const userNames = nearbyTargetUsers.map(u => `User ${u.id.substring(0, 4)}`).join(', ');
      setPassiveAlert(`🚨 TARGET USER ALERT: ${userNames} is in your zone: ${currentZone}!`);
    } else {
      setPassiveAlert(null); 
    }
  }, [userLocations, userId, currentZone, targetUserIds]);

  // Function to broadcast a new alert
  const handleBroadcastAlert = async (e) => {
    e.preventDefault();
    if (!db || !userId || !alertMessage.trim()) return;

    const trimmedMessage = alertMessage.trim();

    try {
      await addDoc(collection(db, getAlertsCollectionPath()), {
        senderId: userId,
        zone: currentZone,
        message: trimmedMessage,
        timestamp: serverTimestamp(),
      });
      setAlertMessage('');
    } catch (e) {
      console.error("Error broadcasting alert:", e);
    }
  };
  
  // Function to dismiss an alert
  const handleDismissAlert = async (alertId) => {
    if (!db) return;
    try {
      await deleteDoc(doc(db, getAlertsCollectionPath(), alertId));
    } catch (e) {
      console.error("Error dismissing alert:", e);
    }
  };

  // Utility to get all other active users for the selection list
  const allOtherActiveUsers = useMemo(() => {
    // Only show users that are actively broadcasting (have a location)
    return userLocations.filter(location => location.id !== userId);
  }, [userLocations, userId]);

  // Get people currently in the same zone (excluding self)
  const peopleInMyZone = useMemo(() => {
    // Note: The logic already correctly excludes the current user ID
    return userLocations.filter(location => 
      location.zone === currentZone
    );
  }, [userLocations, currentZone]);

  // Get people currently in other zones
  const peopleInOtherZones = useMemo(() => {
    return userLocations.filter(location => 
      location.id !== userId && location.zone !== currentZone
    );
  }, [userLocations, userId, currentZone]);

  // Handler for Zone change
  const handleZoneChange = (e) => {
    const newZone = e.target.value;
    setCurrentZone(newZone); // Update local state immediately
    // The useEffect hook listening to currentZone, userId, and isBroadcasting will trigger the Firestore update.
    updateZoneInFirestore(newZone); 
  };
  
  // Handler for Toggling Target Users (NOW PERSISTENT)
  const toggleTargetUser = async (id) => {
    const userDocRef = getPrivateUserDocRef();
    if (!userDocRef) return;
    
    // Calculate the next state first
    const newTargetIds = targetUserIds.includes(id) 
      ? targetUserIds.filter(targetId => targetId !== id)
      : [...targetUserIds, id];

    // Optimistically update local state
    setTargetUserIds(newTargetIds);

    // Save the new state to Firestore
    try {
      await setDoc(userDocRef, { targetUserIds: newTargetIds }, { merge: true });
    } catch (e) {
      console.error("Error saving target list:", e);
      // Optional: Revert local state if save fails
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-gray-50">
        <div className="text-xl font-semibold text-gray-700">Connecting to the network...</div>
      </div>
    );
  }

  // Helper component for user identification
  const UserChip = ({ id, isTarget = false, onClick }) => {
    const baseClasses = "inline-flex items-center px-3 py-1 mr-2 mb-2 text-sm font-medium rounded-full cursor-pointer transition duration-150 ease-in-out";
    const targetClasses = isTarget 
      ? "bg-purple-600 text-white shadow-md hover:bg-purple-700 ring-2 ring-purple-300" 
      : "bg-blue-100 text-blue-800 hover:bg-blue-200";
      
    const displayId = `User ${id ? id.substring(0, 6) : 'N/A'}`;

    return (
      <span 
        className={`${baseClasses} ${targetClasses}`}
        onClick={onClick}
      >
        <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4 mr-1" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5.121 17.804A13.937 13.937 0 0112 16c2.5 0 4.847.655 6.879 1.804M15 10a3 3 0 11-6 0 3 3 0 016 0zm6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
        {displayId}
        {isTarget && (
          <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4 ml-1" viewBox="0 0 20 20" fill="currentColor">
            <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
          </svg>
        )}
      </span>
    );
  };

  return (
    <div className="min-h-screen bg-gray-50 p-4 sm:p-8 font-inter">
      <script src="https://cdn.tailwindcss.com"></script>
      <div className="max-w-4xl mx-auto">
        <h1 className="text-3xl font-extrabold text-gray-900 mb-2">School Zone Proximity Radar</h1>
        <p className="text-sm text-gray-500 mb-6">
          <span className="font-semibold text-gray-700">Your ID:</span> {userId}
          <span className="ml-4">| Status: {isBroadcasting ? <span className="text-green-600 font-semibold">Broadcasting Location</span> : <span className="text-red-600 font-semibold">Invisible</span>}</span>
        </p>

        {/* --- ALERT DISPLAY SECTION --- */}
        <div className="space-y-4 mb-8">
            {/* Passive Alert (Target User entered zone) */}
            {passiveAlert && (
              <div className="p-4 text-white bg-red-600 rounded-lg shadow-lg animate-pulse transition duration-300">
                <h3 className="flex items-center text-xl font-bold">
                  <svg xmlns="http://www.w3.org/2000/svg" className="w-6 h-6 mr-2" viewBox="0 0 24 24" fill="currentColor">
                    <path fillRule="evenodd" d="M10.5 3.75a7.5 7.5 0 00-7.258 8.019c.149 1.25.963 2.5 2.571 3.25.5.234 1.05.356 1.62.356.988 0 1.956-.4 2.766-1.125a1.5 1.5 0 012.31 1.708l-.248.56a1.5 1.5 0 001.996 1.096l2.126-1.55c.677-.492 1.391-.875 2.112-1.157a1.5 1.5 0 012.112 1.053l.363 1.089a.75.75 0 00.995.495l2.427-1.458c.842-.505 1.465-1.503 1.465-2.613V12a10.5 10.5 0 00-21 0v.168A7.5 7.5 0 0010.5 3.75z" clipRule="evenodd" />
                  </svg>
                  {passiveAlert}
                </h3>
                <p className="text-sm font-light">They are on your personal watch list and just came near.</p>
              </div>
            )}
            
            {/* Active/Broadcast Alerts (Sent by others in your zone) */}
            {broadcastAlerts.map(alert => (
              <div key={alert.id} className="p-4 bg-yellow-100 rounded-lg shadow-lg border-l-4 border-yellow-500">
                <div className="flex justify-between items-start">
                    <div>
                        <h3 className="text-lg font-bold text-yellow-800 flex items-center">
                            <svg xmlns="http://www.w3.org/2000/svg" className="w-5 h-5 mr-2 text-yellow-600" viewBox="0 0 24 24" fill="currentColor">
                                <path fillRule="evenodd" d="M9.401 3.003c1.155-2.013 4.043-2.013 5.198 0 .153.264.385.587.494.946.06.207.13.435.203.662C16.8 6.424 18 8.369 18 10.5c0 3.866-3.134 7-7 7s-7-3.134-7-7c0-2.131 1.2-4.076 2.905-6.089.073-.227.143-.455.203-.662.109-.359.341-.682.494-.946zm2.495 16.402A10.5 10.5 0 0112 22.5a10.5 10.5 0 01-2.495-3.095z" clipRule="evenodd" />
                            </svg>
                            ZONE ALERT: <span className="ml-1 font-normal italic">{alert.message}</span>
                        </h3>
                        <p className="text-sm text-yellow-700 ml-7">
                            — Sent by User {alert.senderId.substring(0, 6)}
                        </p>
                    </div>
                    {alert.senderId === userId && (
                        <button 
                            onClick={() => handleDismissAlert(alert.id)}
                            className="text-xs px-2 py-1 bg-yellow-500 text-white rounded-md hover:bg-yellow-600 transition"
                        >
                            Dismiss
                        </button>
                    )}
                </div>
              </div>
            ))}
        </div>
        {/* --- END ALERT DISPLAY SECTION --- */}


        {/* Zone Selector and Privacy Mode */}
        <div className="p-6 bg-white rounded-xl shadow-lg border border-blue-200 mb-8">
          <h2 className="text-xl font-semibold text-gray-800 mb-4">1. Your Location & Visibility Status</h2>
          <div className="flex flex-col md:flex-row md:justify-between space-y-4 md:space-y-0">
            
            {/* Zone Selector */}
            <div className="flex flex-col space-y-2">
              <label htmlFor="zone-selector" className="text-lg font-medium text-gray-600">I am currently in:</label>
              <div className="relative w-full md:w-80">
                <select
                  id="zone-selector"
                  value={currentZone}
                  onChange={handleZoneChange}
                  disabled={!isBroadcasting}
                  className={`block w-full px-4 py-3 pr-8 text-base text-gray-900 border rounded-lg appearance-none transition duration-150 ${isBroadcasting ? 'bg-gray-50 border-gray-300 focus:ring-blue-500 focus:border-blue-500' : 'bg-gray-200 border-gray-400 cursor-not-allowed opacity-70'}`}
                >
                  {AVAILABLE_ZONES.map(zone => (
                    <option key={zone} value={zone}>{zone}</option>
                  ))}
                </select>
                <div className="absolute inset-y-0 right-0 flex items-center px-2 pointer-events-none">
                  <svg className="w-5 h-5 text-gray-400" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor">
                    <path fillRule="evenodd" d="M5.293 7.293a1 1 0 011.414 0L10 10.586l3.293-3.293a1 1 0 111.414 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 010-1.414z" clipRule="evenodd" />
                  </svg>
                </div>
              </div>
            </div>

            {/* Privacy Mode Toggle */}
            <div className="flex flex-col space-y-2 pt-1 md:pt-0">
                <label className="text-lg font-medium text-gray-600">Privacy Mode:</label>
                <button
                    onClick={() => setIsBroadcasting(prev => !prev)}
                    className={`flex items-center justify-center px-4 py-3 text-lg font-bold rounded-lg shadow-md transition duration-150 transform active:scale-95 w-full md:w-56 ${isBroadcasting 
                        ? 'bg-red-500 text-white hover:bg-red-600' 
                        : 'bg-green-500 text-white hover:bg-green-600'
                    }`}
                >
                    {isBroadcasting ? 'GO INVISIBLE' : 'GO VISIBLE'}
                    <svg xmlns="http://www.w3.org/2000/svg" className={`w-6 h-6 ml-2 ${isBroadcasting ? 'animate-bounce' : 'animate-none'}`} viewBox="0 0 24 24" fill="currentColor">
                        {isBroadcasting ? (
                            <path fillRule="evenodd" d="M3.5 6a.5.5 0 00-.5.5v11a.5.5 0 00.5.5h17a.5.5 0 00.5-.5v-11a.5.5 0 00-.5-.5H3.5zM4 7v10h16V7H4zm1 1.5h14v8H5v-8z" />
                        ) : (
                            <path d="M11.828 2.21A2.5 2.5 0 009.5 0H2.5A2.5 2.5 0 000 2.5v15A2.5 2.5 0 002.5 20h7A2.5 2.5 0 0012 17.5v-15a2.5 2.5 0 00-.172-1.29zM10.5 17.5A1.5 1.5 0 019 19H2.5A1.5 1.5 0 011 17.5v-15A1.5 1.5 0 012.5 1H9a1.5 1.5 0 011.5 1.5v15z" clipRule="evenodd" fillRule="evenodd" />
                        )}
                        <path d="M12.75 12a.75.75 0 000-1.5H9.75a.75.75 0 000 1.5h3z" />
                    </svg>
                </button>
            </div>
          </div>
        </div>
        
        {/* Active Alert BROADCAST */}
        <div className="p-6 bg-yellow-50 rounded-xl shadow-lg border border-yellow-300 mb-8">
            <h2 className="text-xl font-semibold text-gray-800 mb-4">2. Broadcast Alert to Everyone in My Zone ({currentZone})</h2>
            <form onSubmit={handleBroadcastAlert} className="space-y-4">
                <input
                    type="text"
                    value={alertMessage}
                    onChange={(e) => setAlertMessage(e.target.value)}
                    placeholder="e.g., Unknown person near the 700 Science Lab."
                    required
                    disabled={!isBroadcasting}
                    className={`block w-full px-4 py-3 text-base text-gray-900 border border-yellow-300 rounded-lg transition duration-150 shadow-sm ${!isBroadcasting ? 'bg-gray-200 cursor-not-allowed' : 'bg-white focus:ring-yellow-500 focus:border-yellow-500'}`}
                />
                <button
                    type="submit"
                    disabled={!alertMessage.trim() || !isBroadcasting}
                    className="w-full px-4 py-3 text-lg font-bold text-white bg-yellow-600 rounded-lg shadow-md hover:bg-yellow-700 disabled:bg-gray-400 transition duration-150"
                >
                    SEND INSTANT ALERT TO ZONE
                </button>
            </form>
            <p className="mt-3 text-sm text-gray-600">
                This alert will instantly appear for everyone currently logged into this zone.
            </p>
        </div>


        {/* Target User Selector (Passive Alert Configuration) */}
        <div className="p-6 bg-white rounded-xl shadow-lg border border-purple-200 mb-8">
          <h2 className="text-xl font-semibold text-gray-800 mb-4">3. Configure Personal Target Alerts (Passive)</h2>
          {allOtherActiveUsers.length > 0 ? (
            <div className="flex flex-wrap border border-dashed border-purple-300 p-4 rounded-lg">
              {allOtherActiveUsers.map(user => (
                <UserChip 
                  key={user.id} 
                  id={user.id} 
                  isTarget={targetUserIds.includes(user.id)}
                  onClick={() => toggleTargetUser(user.id)}
                />
              ))}
            </div>
          ) : (
            <p className="text-gray-500 italic">No other active users detected to set as targets (they might be invisible).</p>
          )}
          <p className="mt-3 text-sm text-gray-600">
            Click a user to toggle tracking. The **Red Target Alert** only triggers if a user you've selected enters your current zone.
          </p>
        </div>


        {/* Real-time Status */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          
          {/* My Zone Status */}
          <div className="p-6 bg-green-50 rounded-xl shadow-inner border border-green-300">
            <h2 className="text-xl font-semibold text-green-800 mb-4 flex items-center">
              <svg xmlns="http://www.w3.org/2000/svg" className="w-6 h-6 mr-2" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17.657 16.727A8 8 0 016.343 7.273L12 12l-5.657 5.657z" />
              </svg>
              People In My Zone: {currentZone}
            </h2>
            <div className="min-h-[6rem]">
              {peopleInMyZone.length > 0 ? (
                <div>
                  <p className="text-sm text-green-700 mb-2">You are *not* alone! {peopleInMyZone.length} other(s) are here:</p>
                  <div className="flex flex-wrap">
                    {peopleInMyZone.map(user => (
                      <UserChip key={user.id} id={user.id} isTarget={targetUserIds.includes(user.id)} />
                    ))}
                  </div>
                </div>
              ) : (
                <p className="text-lg font-medium text-green-900">It's quiet here. You are currently alone.</p>
              )}
            </div>
          </div>

          {/* Other Zones Status */}
          <div className="p-6 bg-gray-100 rounded-xl shadow-inner border border-gray-300">
            <h2 className="text-xl font-semibold text-gray-700 mb-4 flex items-center">
              <svg xmlns="http://www.w3.org/2000/svg" className="w-6 h-6 mr-2" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.746 0 3.332.477 4.5 1.253v13C19.832 18.477 18.246 18 16.5 18s-3.332.477-4.5 1.253" />
              </svg>
              Active Users in Other Zones
            </h2>
            <div className="space-y-3 max-h-48 overflow-y-auto pr-2">
              {peopleInOtherZones.length > 0 ? (
                peopleInOtherZones.map(user => (
                  <div key={user.id} className="flex justify-between items-center text-sm p-2 bg-white rounded-lg shadow-sm">
                    <UserChip id={user.id} isTarget={targetUserIds.includes(user.id)} />
                    <span className="font-medium text-purple-600 truncate">{user.zone}</span>
                  </div>
                ))
              ) : (
                <p className="text-gray-500">No other users online.</p>
              )}
            </div>
          </div>

        </div>
      </div>
    </div>
  );
};

export default App;
