import React from 'react';
import { formatLocalDateTime } from '../shared/local-dates.mjs';

export function LocalDateTime({ value, fallback = '未知' }) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return fallback;
  return <time dateTime={value} title={value}>{formatLocalDateTime(value)}</time>;
}
