import { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from 'react';
import { toast } from 'sonner';
import {
  authenticateUser,
  registerUser,
  updateUserProfile,
  type AuthenticatedUser,
  type ProfileUpdate,
} from '@/services/auth';
import { readStorage, removeStorage, writeStorage } from '@/services/storage';
import { SESSAO_EXPIRADA_EVENT, setToken } from '@/services/apiClient';

const AUTH_STORAGE_KEY = 'powerball:user';
const LEGACY_AUTH_STORAGE_KEY = 'datafin:user';

function lerUsuarioSalvo(): AuthenticatedUser | null {
  const atual = readStorage<AuthenticatedUser | null>(AUTH_STORAGE_KEY, null);
  if (atual) return atual;
  const legado = readStorage<AuthenticatedUser | null>(LEGACY_AUTH_STORAGE_KEY, null);
  if (legado) {
    writeStorage(AUTH_STORAGE_KEY, legado);
    removeStorage(LEGACY_AUTH_STORAGE_KEY);
    return legado;
  }
  return null;
}

interface AuthContextType {
  user: AuthenticatedUser | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<{ success: boolean; message?: string; user?: AuthenticatedUser }>;
  register: (name: string, email: string, password: string) => Promise<{ success: boolean; message?: string; user?: AuthenticatedUser }>;
  updateProfile: (profile: ProfileUpdate) => Promise<{ success: boolean; message?: string; user?: AuthenticatedUser }>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextType>({} as AuthContextType);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthenticatedUser | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    const bootstrap = async () => {
      if (!cancelled) {
        setUser(lerUsuarioSalvo());
        setLoading(false);
      }
    };

    void bootstrap();

    const handleStorage = (event: StorageEvent) => {
      if (event.key === AUTH_STORAGE_KEY) {
        setUser(readStorage<AuthenticatedUser | null>(AUTH_STORAGE_KEY, null));
      }
    };

    // O JWT expira: quando o servidor recusa o token, a sessão acaba aqui
    // também, em vez de o site seguir mostrando um usuário que não está logado.
    const handleSessaoExpirada = () => {
      setUser(null);
      removeStorage(AUTH_STORAGE_KEY);
      toast.warning('Sua sessão expirou. Entre de novo para continuar sincronizando.', {
        id: 'sessao-expirada',
      });
    };

    window.addEventListener('storage', handleStorage);
    window.addEventListener(SESSAO_EXPIRADA_EVENT, handleSessaoExpirada);

    return () => {
      cancelled = true;
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener(SESSAO_EXPIRADA_EVENT, handleSessaoExpirada);
    };
  }, []);

  const login = async (email: string, password: string) => {
    const result = await authenticateUser(email, password);
    if (result.success && result.user) {
      setUser(result.user);
      writeStorage(AUTH_STORAGE_KEY, result.user);
    }
    return result;
  };

  const register = async (name: string, email: string, password: string) => {
    const result = await registerUser(name, email, password);
    if (result.success) {
      const loginResult = await authenticateUser(email, password);
      if (loginResult.success && loginResult.user) {
        setUser(loginResult.user);
        writeStorage(AUTH_STORAGE_KEY, loginResult.user);
      }
    }
    return result;
  };

  const updateProfileHandler = useCallback(async (profile: ProfileUpdate) => {
    if (!user) {
      return { success: false, message: 'Usuário não autenticado' };
    }

    const result = await updateUserProfile(user.email, profile);
    if (result.success && result.user) {
      setUser(result.user);
      writeStorage(AUTH_STORAGE_KEY, result.user);
    }

    return result;
  }, [user]);

  const logout = () => {
    setUser(null);
    removeStorage(AUTH_STORAGE_KEY);
    setToken(null);
  };

  return (
    <AuthContext.Provider value={{ user, loading, login, register, updateProfile: updateProfileHandler, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
