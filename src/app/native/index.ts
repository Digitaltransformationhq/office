// Native-only code for the Android/iOS app. The app loads the live site
// (https://office.kapsca.in) in a Capacitor WebView, so this code ships with the
// website and runs only when Capacitor's native bridge is present — never in a
// normal browser.
import './mobile.css';
import './bridge';
import './push';

// Let the page draw under the status bar/notch; mobile.css pads with safe-area insets.
const viewport = document.querySelector('meta[name="viewport"]');
if (viewport && !/viewport-fit/.test(viewport.getAttribute('content') || '')) {
  viewport.setAttribute('content', `${viewport.getAttribute('content')}, viewport-fit=cover`);
}
