import { createContext, useContext, useState, useEffect, useCallback } from 'react';
import api, { setAuthToken, setUnauthorizedHandler } from '../api/axios';

const AuthContext = createContext();

export const AuthProvider = ({ children }) => {
  const [token, setToken] = useState(null);
  const [admin, setAdmin] = useState(null);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [loading, setLoading] = useState(true);

  const logout = useCallback(() => {
    setAuthToken(null);
    setToken(null);
    setAdmin(null);
    setIsAuthenticated(false);
  }, []);

  const login = useCallback((nextToken, adminData = null) => {
    if (!nextToken || typeof nextToken !== 'string') {
      logout();
      return;
    }
    setAuthToken(nextToken);
    setToken(nextToken);
    setAdmin(adminData);
    setIsAuthenticated(true);
  }, [logout]);

  const verifySession = useCallback(async () => {
    if (!token) {
      return false;
    }
    try {
      const response = await api.get('/auth/me');
      if (response.data?.valid && response.data?.admin) {
        setAdmin(response.data.admin);
        setIsAuthenticated(true);
        return true;
      }
      logout();
      return false;
    } catch {
      logout();
      return false;
    }
  }, [token, logout]);

  useEffect(() => {
    setUnauthorizedHandler(logout);
    return () => setUnauthorizedHandler(null);
  }, [logout]);

  useEffect(() => {
    // Clear any stale legacy token keys left in localStorage from older builds.
    localStorage.removeItem('adminToken');
    localStorage.removeItem('promoToken');
    setLoading(false);
  }, []);

  return (
    <AuthContext.Provider value={{ isAuthenticated, admin, loading, login, logout, verifySession }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return context;
};