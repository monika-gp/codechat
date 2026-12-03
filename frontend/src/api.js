import axios from 'axios';

const api = axios.create({
  baseURL: 'https://codechat-lcl0.onrender.com/api',
});

// An expired or invalid token comes back as 401: clear it and go to the login page.
// Login and signup are skipped, because a wrong password also fails and must show its own error.
api.interceptors.response.use(
  (res) => res,
  (err) => {
    const url = err.config?.url || '';
    if (err.response?.status === 401 && !url.startsWith('/auth')) {
      localStorage.removeItem('token');
      localStorage.removeItem('email');
      window.location.href = '/login';
    }
    return Promise.reject(err);
  }
);

export default api;
