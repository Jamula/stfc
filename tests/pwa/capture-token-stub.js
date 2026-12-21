function hook(name) {
  return (...args) => {
    const fn = globalThis.__stfcCapture?.[name];
    if (!fn) throw new Error(`Capture stub ${name} is not installed.`);
    return fn(...args);
  };
}

export const beginEmailLogin = hook("beginEmailLogin");
export const captureToken = hook("captureToken");
export const clickFirstAvailable = hook("clickFirstAvailable");
export const fillOtp = hook("fillOtp");
export const findOtpEntry = hook("findOtpEntry");
