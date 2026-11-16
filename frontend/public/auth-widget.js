/**
 * Account widget — shared by every app in the family.
 *
 * Talks to the endpoints from the Python `auth` package
 * (`/api/auth/status`, `/auth/login|register|guest|logout|me`), keeps the JWT in
 * localStorage and injects `Authorization: Bearer …` into same-origin API calls.
 * The server also sets an HttpOnly cookie so media/streaming requests work.
 *
 * Host requirements: an element with id="authHeader" and this file + its CSS.
 */
(function () {
    'use strict';

    var TOKEN_KEY = 'auth_token';
    var cfg = null;
    var overlay = null;
    var headerEl = null;
    var gate = null;
    var setTab = null;
    var lastError = '';

    function token() {
        try {
            return localStorage.getItem(TOKEN_KEY) || '';
        } catch (_) {
            return '';
        }
    }

    function setToken(value) {
        try {
            if (value) localStorage.setItem(TOKEN_KEY, value);
            else localStorage.removeItem(TOKEN_KEY);
        } catch (_) { /* private mode */ }
    }

    function el(tag, attrs, kids) {
        var node = document.createElement(tag);
        Object.keys(attrs || {}).forEach(function (key) {
            var value = attrs[key];
            if (value === null || value === undefined) return;
            if (key === 'class') node.className = value;
            else if (key === 'text') node.textContent = value;
            else if (key.indexOf('on') === 0 && typeof value === 'function') {
                node.addEventListener(key.slice(2), value);
            } else node.setAttribute(key, value);
        });
        (kids || []).forEach(function (kid) {
            if (kid !== null && kid !== undefined) {
                node.appendChild(typeof kid === 'string' ? document.createTextNode(kid) : kid);
            }
        });
        return node;
    }

    function input(type, autocomplete, placeholder) {
        return el('input', {
            type: type,
            class: 'authw-input',
            autocomplete: autocomplete || 'off',
            placeholder: placeholder || ''
        });
    }

    function labeled(label, control) {
        return el('label', { class: 'authw-field' }, [el('span', { class: 'authw-label', text: label }), control]);
    }

    function showError(message) {
        lastError = message || '';
        var box = document.getElementById('authwError');
        if (!box) return;
        box.textContent = lastError;
        box.classList.toggle('is-visible', Boolean(lastError));
    }

    // ── networking ───────────────────────────────────────────────────────────

    var nativeFetch = window.fetch.bind(window);

    function authFetch(path, options) {
        var opts = options || {};
        var headers = new Headers(opts.headers || {});
        if (token()) headers.set('Authorization', 'Bearer ' + token());
        opts.headers = headers;
        return nativeFetch(path, opts);
    }

    /** Merge the Bearer token into ordinary app fetches for same-origin APIs. */
    window.fetch = function (resource, init) {
        try {
            var url = typeof resource === 'string' ? resource : (resource && resource.url) || '';
            var isApi = url.indexOf('/api/') === 0 || url.indexOf('/auth/') === 0;
            if (isApi && token()) {
                init = init || {};
                var headers = new Headers(init.headers || (typeof resource !== 'string' && resource.headers) || {});
                if (!headers.has('Authorization')) headers.set('Authorization', 'Bearer ' + token());
                init.headers = headers;
            }
        } catch (_) { /* fall through to the native call */ }
        return nativeFetch(resource, init);
    };

    function postJson(path, payload) {
        return authFetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload === undefined ? undefined : JSON.stringify(payload)
        }).then(function (response) {
            return response.json().catch(function () { return {}; }).then(function (data) {
                return { ok: response.ok, status: response.status, data: data };
            });
        });
    }

    // ── passkeys (WebAuthn) ──────────────────────────────────────────────────

    function b64urlToBytes(value) {
        var text = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
        while (text.length % 4) text += '=';
        var binary = atob(text);
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }

    function bytesToB64url(buffer) {
        var bytes = new Uint8Array(buffer);
        var binary = '';
        for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    function creationOptions(publicKey) {
        var options = {
            challenge: b64urlToBytes(publicKey.challenge),
            rp: publicKey.rp,
            user: {
                id: b64urlToBytes(publicKey.user.id),
                name: publicKey.user.name,
                displayName: publicKey.user.displayName || publicKey.user.name
            },
            pubKeyCredParams: publicKey.pubKeyCredParams,
            timeout: publicKey.timeout,
            attestation: publicKey.attestation || 'none',
            authenticatorSelection: publicKey.authenticatorSelection || {
                residentKey: 'preferred',
                userVerification: 'preferred'
            }
        };
        if (publicKey.excludeCredentials && publicKey.excludeCredentials.length) {
            options.excludeCredentials = publicKey.excludeCredentials.map(function (item) {
                return { id: b64urlToBytes(item.id), type: item.type || 'public-key', transports: item.transports };
            });
        }
        return { publicKey: options };
    }

    function requestOptions(publicKey) {
        var options = {
            challenge: b64urlToBytes(publicKey.challenge),
            rpId: publicKey.rpId,
            timeout: publicKey.timeout,
            userVerification: publicKey.userVerification || 'preferred'
        };
        if (publicKey.allowCredentials && publicKey.allowCredentials.length) {
            options.allowCredentials = publicKey.allowCredentials.map(function (item) {
                return { id: b64urlToBytes(item.id), type: item.type || 'public-key', transports: item.transports };
            });
        }
        return { publicKey: options };
    }

    function credentialJSON(credential) {
        var response = credential.response;
        var out = {
            id: credential.id,
            rawId: bytesToB64url(credential.rawId),
            type: credential.type,
            clientExtensionResults: (credential.getClientExtensionResults && credential.getClientExtensionResults()) || {},
            response: { clientDataJSON: bytesToB64url(response.clientDataJSON) }
        };
        if (response.attestationObject) out.response.attestationObject = bytesToB64url(response.attestationObject);
        if (response.authenticatorData) out.response.authenticatorData = bytesToB64url(response.authenticatorData);
        if (response.signature) out.response.signature = bytesToB64url(response.signature);
        if (response.userHandle) out.response.userHandle = bytesToB64url(response.userHandle);
        if (response.getTransports) {
            try { out.response.transports = response.getTransports(); } catch (_) { /* older browsers */ }
        }
        return out;
    }

    function passkeySupported() {
        return Boolean(window.PublicKeyCredential && navigator.credentials);
    }

    function flashNote(message) {
        if (!findHeader()) return;
        var note = headerEl.querySelector('.authw-note');
        if (!note) {
            note = el('span', { class: 'authw-note', role: 'status' }, []);
            headerEl.appendChild(note);
        }
        note.textContent = message;
        note.classList.add('is-visible');
        clearTimeout(note._noteTimer);
        note._noteTimer = setTimeout(function () { note.classList.remove('is-visible'); }, 5000);
    }

    function passkeyLogin(username, button) {
        showError('');
        if (!passkeySupported()) {
            showError('This browser does not support passkeys');
            return;
        }
        if (button) button.disabled = true;
        postJson('/auth/passkey/login/begin', username ? { username: username } : {})
            .then(function (res) {
                if (!res.ok) throw new Error(res.data.error || 'Passkey sign-in is unavailable');
                var started = res.data;
                return navigator.credentials.get(requestOptions(started.publicKey)).then(function (credential) {
                    return postJson('/auth/passkey/login/complete', {
                        challenge_id: started.challenge_id,
                        credential: credentialJSON(credential)
                    });
                });
            })
            .then(function (res) {
                if (!res.ok) {
                    showError(res.data.error || 'Passkey sign-in failed');
                    if (button) button.disabled = false;
                    return;
                }
                onAuthenticated(res.data);
            })
            .catch(function (error) {
                var cancelled = error && (error.name === 'NotAllowedError' || error.name === 'AbortError');
                showError(cancelled ? 'Passkey prompt cancelled' : (error && error.message) || 'Passkey sign-in failed');
                if (button) button.disabled = false;
            });
    }

    function addPasskey() {
        if (!passkeySupported()) {
            flashNote('This browser does not support passkeys');
            return;
        }
        postJson('/auth/passkey/register/begin', {})
            .then(function (res) {
                if (!res.ok) throw new Error(res.data.error || 'Could not start passkey setup');
                var started = res.data;
                return navigator.credentials.create(creationOptions(started.publicKey)).then(function (credential) {
                    return postJson('/auth/passkey/register/complete', {
                        challenge_id: started.challenge_id,
                        credential: credentialJSON(credential)
                    });
                });
            })
            .then(function (res) {
                if (!res.ok) {
                    flashNote(res.data.error || 'Passkey setup failed');
                    return;
                }
                flashNote('Passkey added to your account');
                loadMe();
            })
            .catch(function (error) {
                var cancelled = error && (error.name === 'NotAllowedError' || error.name === 'AbortError');
                flashNote(cancelled ? 'Passkey prompt cancelled' : (error && error.message) || 'Passkey setup failed');
            });
    }

    // ── modal ────────────────────────────────────────────────────────────────

    function openModal() {
        if (!overlay) return;
        overlay.classList.add('is-open');
        var first = overlay.querySelector('input');
        if (first) first.focus();
    }

    function closeModal() {
        if (!overlay || (cfg && cfg.require_auth)) return;
        overlay.classList.remove('is-open');
    }

    function onAuthenticated(result) {
        setToken(result.token);
        if (gate) {
            gate.classList.add('is-fading');
            setTimeout(function () { window.location.reload(); }, 180);
        } else {
            window.location.reload();
        }
    }

    function submit(path, payload, button) {
        showError('');
        if (button) button.disabled = true;
        postJson(path, payload)
            .then(function (res) {
                if (!res.ok) {
                    showError(res.data.error || 'Request failed');
                    if (res.data.code === 'passkey_required') {
                        passkeyLogin(payload && payload.username, button);
                        return;
                    }
                    if (button) button.disabled = false;
                    return;
                }
                onAuthenticated(res.data);
            })
            .catch(function () {
                showError('Network error, please try again');
                if (button) button.disabled = false;
            });
    }

    function buildModal() {
        var errorBox = el('div', { class: 'authw-error', id: 'authwError' });

        var signInUser = input('text', 'username', 'Username');
        var signInPass = input('password', 'current-password', 'Password');
        var remember = el('input', { type: 'checkbox' });
        remember.checked = true;
        var signInBtn = el('button', { type: 'submit', class: 'authw-submit' }, ['Sign in']);
        var signInForm = el('form', {
            class: 'authw-form',
            onsubmit: function (event) {
                event.preventDefault();
                submit('/auth/login', { username: signInUser.value.trim(), password: signInPass.value }, signInBtn);
            }
        }, [
            labeled('Username', signInUser),
            labeled('Password', signInPass),
            el('label', { class: 'authw-remember' }, [remember, el('span', { text: 'Remember me' })]),
            signInBtn
        ]);

        if (cfg.passkey_enabled && passkeySupported()) {
            var passkeyBtn = el('button', {
                type: 'button',
                class: 'authw-passkey-btn',
                onclick: function () { passkeyLogin(signInUser.value.trim(), passkeyBtn); }
            }, ['Use a passkey instead']);
            signInForm.appendChild(
                el('div', { class: 'authw-passkey' }, [
                    el('span', { class: 'authw-passkey-or', text: 'or' }),
                    passkeyBtn
                ])
            );
        }

        var regUser = input('text', 'username', 'Username (3–32 chars)');
        var regEmail = input('email', 'email', 'Email (optional)');
        var regPass = input('password', 'new-password', 'Password (min 12 chars)');
        var regPass2 = input('password', 'new-password', 'Confirm password');
        var regBtn = el('button', { type: 'submit', class: 'authw-submit' }, ['Create account']);
        var registerForm = el('form', {
            class: 'authw-form',
            onsubmit: function (event) {
                event.preventDefault();
                if (regPass.value !== regPass2.value) {
                    showError('Passwords do not match');
                    return;
                }
                submit('/auth/register', {
                    username: regUser.value.trim(),
                    email: regEmail.value.trim(),
                    password: regPass.value
                }, regBtn);
            }
        }, [
            labeled('Username', regUser),
            labeled('Email (optional)', regEmail),
            labeled('Password (12+ chars, mixed case + number)', regPass),
            labeled('Confirm password', regPass2),
            regBtn
        ]);
        registerForm.classList.add('authw-hidden');

        var tabSignIn = el('button', {
            type: 'button',
            class: 'authw-tab is-active',
            onclick: function () { setTab('signin'); }
        }, ['Sign in']);
        var tabRegister = el('button', {
            type: 'button',
            class: 'authw-tab',
            onclick: function () { setTab('register'); }
        }, ['Register']);

        setTab = function (name) {
            var registering = name === 'register';
            tabSignIn.classList.toggle('is-active', !registering);
            tabRegister.classList.toggle('is-active', registering);
            signInForm.classList.toggle('authw-hidden', registering);
            registerForm.classList.toggle('authw-hidden', !registering);
            showError('');
        };

        var tabs = null;
        if (cfg.registration_enabled) {
            tabs = el('div', { class: 'authw-tabs' }, [tabSignIn, tabRegister]);
        }

        var guestSection = null;
        if (cfg.guest_login_enabled) {
            var guestBtn = el('button', {
                type: 'button',
                class: 'authw-guest-btn',
                onclick: function () {
                    showError('');
                    guestBtn.disabled = true;
                    guestBtn.textContent = 'Creating guest session…';
                    postJson('/auth/guest')
                        .then(function (res) {
                            if (!res.ok) {
                                showError(res.data.error || 'Guest login failed');
                                guestBtn.disabled = false;
                                guestBtn.textContent = 'Continue as guest';
                                return;
                            }
                            onAuthenticated(res.data);
                        })
                        .catch(function () {
                            showError('Network error, please try again');
                            guestBtn.disabled = false;
                            guestBtn.textContent = 'Continue as guest';
                        });
                }
            }, ['Continue as guest']);
            guestSection = el('div', { class: 'authw-guest' }, [
                el('p', { class: 'authw-guest-note' }, ['Guest sessions expire automatically and are not saved permanently. Create an account to keep your work.']),
                guestBtn
            ]);
        }

        var intro = cfg.require_auth
            ? el('p', { class: 'authw-intro', text: 'Sign in to use ' + cfg.app_name + '.' })
            : el('p', { class: 'authw-intro', text: 'Sign in to keep your work in ' + cfg.app_name + '.' });

        var children = [intro];
        if (tabs) children.push(tabs);
        children.push(errorBox, signInForm, registerForm);
        if (guestSection) children.push(guestSection);

        var headKids = [el('h2', { text: cfg.app_name + ' — Account' })];
        if (!cfg.require_auth) {
            headKids.push(el('button', {
                class: 'authw-close',
                type: 'button',
                title: 'Close',
                onclick: closeModal
            }, ['✕']));
        }

        overlay = el('div', {
            class: 'authw-overlay',
            id: 'authwOverlay',
            role: 'dialog',
            'aria-modal': 'true'
        }, [
            el('div', { class: 'authw-dialog' }, [
                el('div', { class: 'authw-head' }, headKids),
                el('div', { class: 'authw-body' }, children)
            ])
        ]);

        overlay.addEventListener('click', function (event) {
            if (event.target === overlay) closeModal();
        });
        document.addEventListener('keydown', function (event) {
            if (event.key === 'Escape') closeModal();
        });
        document.body.appendChild(overlay);
    }

    // ── gate ─────────────────────────────────────────────────────────────────

    function buildGate() {
        if (gate) return;
        gate = el('div', { class: 'authw-gate', id: 'authwGate' }, [
            el('div', { class: 'authw-gate-card' }, [
                el('div', { class: 'authw-gate-logo' }, [cfg.app_name.slice(0, 2).toUpperCase()]),
                el('h1', { class: 'authw-gate-title', text: cfg.app_name }),
                el('p', { class: 'authw-gate-sub', text: 'Sign in to continue' }),
                el('button', {
                    class: 'authw-submit',
                    type: 'button',
                    onclick: openModal
                }, [cfg.registration_enabled ? 'Sign in / Register' : 'Sign in'])
            ])
        ]);
        document.body.appendChild(gate);
    }

    // ── header chip ──────────────────────────────────────────────────────────

    function findHeader() {
        if (headerEl && document.body.contains(headerEl)) return headerEl;
        headerEl = document.getElementById('authHeader');
        return headerEl;
    }

    // Frameworks (Vue/React) mount after this script, so the host may not exist yet.
    function whenHeaderReady(callback, attempts) {
        if (findHeader()) {
            headerEl.classList.add('is-ready');
            callback();
            return;
        }
        if ((attempts || 0) <= 0) return;
        setTimeout(function () { whenHeaderReady(callback, attempts - 1); }, 100);
    }

    function renderHeader(user) {
        if (!findHeader()) return;
        headerEl.textContent = '';
        headerEl.classList.add('is-ready');

        if (!user) {
            headerEl.appendChild(el('button', {
                class: 'authw-chip',
                type: 'button',
                onclick: openModal
            }, ['Sign in']));
            return;
        }

        var menu = el('div', { class: 'authw-menu' }, []);
        var adminUrl = headerEl.getAttribute('data-auth-admin-url');
        if (user.role === 'admin' && adminUrl) {
            menu.appendChild(el('a', { class: 'authw-menu-item', href: adminUrl }, ['Admin panel']));
        }
        if (cfg.passkey_enabled && !user.is_guest && user.role !== 'guest' && passkeySupported()) {
            menu.appendChild(el('button', {
                class: 'authw-menu-item',
                type: 'button',
                onclick: function (event) {
                    event.stopPropagation();
                    menu.classList.remove('is-open');
                    addPasskey();
                }
            }, [user.passkeys ? 'Add another passkey' : 'Add a passkey']));
        }
        menu.appendChild(el('button', {
            class: 'authw-menu-item authw-danger',
            type: 'button',
            onclick: logout
        }, ['Log out']));

        var guest = user.role === 'guest' || user.is_guest;
        var suffix = guest ? ' (guest)' : (user.role === 'admin' ? ' (admin)' : '');
        var chip = el('button', {
            class: 'authw-chip' + (guest ? ' is-guest' : ''),
            type: 'button',
            onclick: function (event) {
                event.stopPropagation();
                menu.classList.toggle('is-open');
            }
        }, [user.username + suffix]);

        var wrap = el('div', { class: 'authw-wrap' }, [chip, menu]);
        headerEl.appendChild(wrap);
        document.addEventListener('click', function () { menu.classList.remove('is-open'); });
    }

    function loadMe() {
        if (!token()) {
            whenHeaderReady(function () { renderHeader(null); }, 40);
            return;
        }
        authFetch('/auth/me')
            .then(function (response) {
                if (!response.ok) throw new Error('unauthenticated');
                return response.json();
            })
            .then(function (data) { whenHeaderReady(function () { renderHeader(data.user); }, 40); })
            .catch(function () {
                setToken('');
                whenHeaderReady(function () { renderHeader(null); }, 40);
            });
    }

    function logout() {
        postJson('/auth/logout').catch(function () { /* best effort */ }).then(function () {
            setToken('');
            window.location.reload();
        });
    }

    // ── init ─────────────────────────────────────────────────────────────────

    function init() {
        nativeFetch('/api/auth/status', { headers: { Accept: 'application/json' } })
            .then(function (response) { return response.json(); })
            .then(function (status) {
                cfg = status;
                if (!cfg.auth_enabled) return;

                findHeader();
                if (headerEl) headerEl.classList.add('is-ready');

                buildModal();

                if (cfg.require_auth && !token()) {
                    buildGate();
                    openModal();
                    whenHeaderReady(function () { renderHeader(null); }, 40);
                } else {
                    loadMe();
                }
            })
            .catch(function () { /* auth offline: leave the app untouched */ });
    }

    window.AuthWidget = {
        token: token,
        headers: function () {
            return token() ? { Authorization: 'Bearer ' + token() } : {};
        },
        open: openModal,
        logout: logout,
        refresh: loadMe
    };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
