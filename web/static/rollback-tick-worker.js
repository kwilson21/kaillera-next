// The page requests one wake at a time, so a blocked page never builds up timer messages.
self.onmessage = ({ data: delay }) => {
  setTimeout(() => self.postMessage(null), delay);
};
