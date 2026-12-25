const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api/v1';

interface AuthResponse {
  accessToken: string;
  user: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

class ApiClient {
  private accessToken: string | null = null;
  private isRefreshing = false;
  private refreshSubscribers: ((token: string) => void)[] = [];
  private cache = new Map<string, { data: unknown; timestamp: number }>();
  private inflight = new Map<string, Promise<unknown>>();
  private readonly CACHE_TTL = 20000; // 20 seconds
  private readonly MAX_CACHE_ENTRIES = 100;

  private cloneData<T>(value: T): T {
    if (value === null || typeof value !== 'object') return value;
    if (typeof structuredClone === 'function') {
      try {
        return structuredClone(value);
      } catch {
        // fallback below
      }
    }
    return JSON.parse(JSON.stringify(value)) as T;
  }

  private setCache(key: string, data: unknown) {
    if (this.cache.size >= this.MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
    }
    this.cache.set(key, { data, timestamp: Date.now() });
  }

  clearCache() {
    this.cache.clear();
  }

  prefetch(endpoint: string) {
    const cacheKey = `${endpoint}_`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < this.CACHE_TTL) return;
    if (this.inflight.has(cacheKey)) return;
    void this.request(endpoint).catch(() => {
      // Ignore background prefetch errors
    });
  }

  constructor() {
    if (typeof window !== 'undefined') {
      this.accessToken = localStorage.getItem('accessToken');
    }
  }

  setToken(token: string | null) {
    this.accessToken = token;
    if (typeof window !== 'undefined') {
      if (token) {
        localStorage.setItem('accessToken', token);
      } else {
        localStorage.removeItem('accessToken');
      }
    }
  }

  getToken() {
    return this.accessToken;
  }

  private onRefreshed(token: string) {
    this.refreshSubscribers.map((cb) => cb(token));
    this.refreshSubscribers = [];
  }

  private addRefreshSubscriber(cb: (token: string) => void) {
    this.refreshSubscribers.push(cb);
  }

  async request<T = ReturnType<typeof JSON.parse>>(
    endpoint: string,
    options: RequestInit & { bypassCache?: boolean } = {},
  ): Promise<T> {
    const method = (options.method || 'GET').toUpperCase();
    const isGet = method === 'GET';
    const cacheKey = `${endpoint}_${options.body ? JSON.stringify(options.body) : ''}`;

    if (!isGet) {
      this.clearCache();
    } else if (!options.bypassCache) {
      const cached = this.cache.get(cacheKey);
      if (cached && Date.now() - cached.timestamp < this.CACHE_TTL) {
        return this.cloneData(cached.data) as T;
      }
      const existing = this.inflight.get(cacheKey);
      if (existing) {
        return existing.then((res) => this.cloneData(res) as T);
      }
    }

    const url = `${API_BASE_URL}${endpoint}`;
    
    // Set headers
    const headers = new Headers(options.headers || {});
    if (!headers.has('Content-Type') && !(options.body instanceof FormData)) {
      headers.set('Content-Type', 'application/json');
    }
    
    if (this.accessToken) {
      headers.set('Authorization', `Bearer ${this.accessToken}`);
    }

    const config = {
      ...options,
      headers,
    };

    const execPromise = (async (): Promise<T> => {
      const response = await fetch(url, config);

      if (response.status === 401 && endpoint !== '/auth/login' && endpoint !== '/auth/refresh') {
        // Handle token expiration and automatic refresh
        if (!this.isRefreshing) {
          this.isRefreshing = true;
          try {
            const refreshResponse = await fetch(`${API_BASE_URL}/auth/refresh`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              // Fetch automatically sends cookies on same-origin or with credentials
              credentials: 'include', 
            });

            if (refreshResponse.ok) {
              const refreshData: unknown = await refreshResponse.json();
              const accessToken =
                isRecord(refreshData) && typeof refreshData.accessToken === 'string'
                  ? refreshData.accessToken
                  : null;
              if (!accessToken) {
                throw new Error('Invalid token refresh response');
              }
              this.setToken(accessToken);
              this.isRefreshing = false;
              this.onRefreshed(accessToken);
            } else {
              this.isRefreshing = false;
              this.logout();
              throw new Error('Session expired');
            }
          } catch (refreshError) {
            this.isRefreshing = false;
            this.logout();
            throw refreshError;
          }
        }

        // Wait for the token to refresh and retry
        return new Promise<T>((resolve) => {
          this.addRefreshSubscriber((newToken) => {
            const retryHeaders = new Headers(config.headers);
            retryHeaders.set('Authorization', `Bearer ${newToken}`);
            resolve(this.request<T>(endpoint, { ...config, headers: retryHeaders }));
          });
        });
      }

      if (!response.ok) {
        const errorData: unknown = await response.json().catch(() => ({}));
        let errorMessage = `Request failed with status ${response.status}`;
        if (isRecord(errorData) && Array.isArray(errorData.message)) {
          errorMessage = errorData.message.join(', ');
        } else if (isRecord(errorData) && typeof errorData.message === 'string') {
          errorMessage = errorData.message;
        } else if (isRecord(errorData) && typeof errorData.error === 'string') {
          errorMessage = errorData.error;
        }
        throw new Error(errorMessage);
      }

      // Check if no content response
      if (response.status === 204) {
        return null as T;
      }

      const data: unknown = await response.json();
      if (isGet && !options.bypassCache) {
        this.setCache(cacheKey, data);
      }
      return data as T;
    })();

    if (isGet && !options.bypassCache) {
      this.inflight.set(cacheKey, execPromise);
      try {
        const result = await execPromise;
        return this.cloneData(result);
      } finally {
        this.inflight.delete(cacheKey);
      }
    }

    return execPromise;
  }

  async login(email: string, password: string) {
    this.clearCache();
    const data = await this.request<AuthResponse>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    this.setToken(data.accessToken);
    if (typeof window !== 'undefined') {
      localStorage.setItem('user', JSON.stringify(data.user));
    }
    return data;
  }

  async register(formData: Record<string, unknown>) {
    this.clearCache();
    const data = await this.request<AuthResponse>('/auth/register', {
      method: 'POST',
      body: JSON.stringify(formData),
    });
    this.setToken(data.accessToken);
    if (typeof window !== 'undefined') {
      localStorage.setItem('user', JSON.stringify(data.user));
    }
    return data;
  }

  async logout() {
    this.clearCache();
    try {
      await this.request('/auth/logout', { 
        method: 'POST',
        credentials: 'include',
      });
    } catch (e) {
      console.error('Logout request failed', e);
    } finally {
      this.setToken(null);
      if (typeof window !== 'undefined') {
        localStorage.removeItem('user');
        window.location.href = '/login';
      }
    }
  }

  getUser() {
    if (typeof window !== 'undefined') {
      const userStr = localStorage.getItem('user');
      return userStr ? JSON.parse(userStr) : null;
    }
    return null;
  }
}

export const api = new ApiClient();
export default api;
