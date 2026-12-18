declare global {
  interface Window {
    zE?: (channel: string, command: string, ...args: unknown[]) => Promise<void> | void;
  }
}

const PROFILE_STORAGE = "zen-ecommerce:messaging-profile";

async function getMessagingToken(customerId: string, signal?: AbortSignal): Promise<string> {
  const response = await fetch(`/api/zendesk/token?id=${encodeURIComponent(customerId)}`, { signal });
  const data = response.ok ? await response.json() : null;
  if (!data?.token) throw new Error("Could not sign in to the support chat.");
  return data.token;
}

export async function authenticateSupportCustomer(customerId: string, signal?: AbortSignal): Promise<void> {
  const zE = window.zE;
  if (!zE) throw new Error("Wait for the support chat to connect, then try again.");

  zE("messenger", "hide");
  let initialToken: string | undefined = await getMessagingToken(customerId, signal);
  signal?.throwIfAborted();
  const previousCustomer = localStorage.getItem(PROFILE_STORAGE);
  if (previousCustomer && previousCustomer !== customerId) {
    await zE("messenger", "logoutUser");
  }
  signal?.throwIfAborted();

  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new Error("Support chat sign-in timed out. Try again.")), 12000);
    const finish = (error?: unknown) => {
      window.clearTimeout(timeout);
      if (error) reject(error);
      else resolve();
    };
    zE("messenger", "loginUser", (callback: (jwt: string) => void) => {
      if (signal?.aborted) return;
      if (initialToken) {
        callback(initialToken);
        initialToken = undefined;
        return;
      }
      void getMessagingToken(customerId, signal).then(callback, finish);
    }, (error: unknown) => {
      finish(error ? new Error("Could not sign in to the support chat.") : undefined);
    });
  });
  signal?.throwIfAborted();
  localStorage.setItem(PROFILE_STORAGE, customerId);
  zE("messenger", "show");
}
