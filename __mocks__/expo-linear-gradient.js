// Native-only and shipped as untransformed ESM, like expo-updates. Skeletons
// draw their shimmer with it, so almost any screen can import it.
const React = require('react');
const LinearGradient = ({ children, ...props }) => React.createElement('LinearGradient', props, children);
module.exports = { __esModule: true, LinearGradient, default: LinearGradient };
