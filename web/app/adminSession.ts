// Unlike a cookie, browser storage is scoped to the exact host AND port, so a
// paired mobile page or another HTTPS service cannot receive an admin token.
const key = "staff.admin";
export function adminToken() {
    return sessionStorage.getItem(key) || localStorage.getItem(key);
}
export function adminHeaders() {
    return { Authorization: `Bearer ${adminToken()}` };
}
export function clearLogin() {
    if (sessionStorage.getItem(key)) sessionStorage.removeItem(key);
    else localStorage.removeItem(key);
}
export function saveLogin(token: string, remember: boolean) {
    if (remember) sessionStorage.removeItem(key);
    (remember ? localStorage : sessionStorage).setItem(key, token);
}
export function replaceLogin(previous: string, next: string) {
    if (adminToken() === previous) saveLogin(next, localStorage.getItem(key) === previous);
}
