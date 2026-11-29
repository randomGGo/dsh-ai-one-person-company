import React from 'react';

export function UpdateProgress({ message, download }) {
  const total = download?.totalBytes;
  const received = download?.receivedBytes;
  const percentage = Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(received) && received >= 0 && received <= total
    ? Math.floor(received / total * 100) : undefined;
  return <div className="release-operation-progress">
    <div className="release-operation-label">
      <span role="status">{message}</span>
      {percentage !== undefined && <span aria-hidden="true">{percentage}%</span>}
    </div>
    <progress aria-label={message} max={100} value={percentage} />
  </div>;
}
