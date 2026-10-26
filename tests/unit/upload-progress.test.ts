import { describe, expect, it } from 'vitest';
import { uploadProgressView } from '../../frontend/src/upload-progress';

const batch = { count: 3, index: 1, totalBytes: 300, completedBytes: 0 };

describe('multi-file upload progress', () => {
  it('reports one aggregate bar instead of per-file totals', () => {
    expect(uploadProgressView({ loaded: 30, total: 100 }, batch)).toEqual({ loaded: 30, total: 300 });
    expect(uploadProgressView({ loaded: 100, total: 100 }, batch)).toEqual({ loaded: 100, total: 300 });
  });

  it('keeps the bar steady when the next file starts at zero', () => {
    const before = uploadProgressView({ loaded: 100, total: 100 }, batch);
    const after = uploadProgressView({ loaded: 0, total: 100 }, { ...batch, index: 2, completedBytes: 100 });
    expect(after).toEqual(before);
  });

  it('never overshoots the batch total', () => {
    expect(uploadProgressView({ loaded: 100, total: 100 }, { ...batch, completedBytes: 250 })).toEqual({ loaded: 300, total: 300 });
  });

  it('keeps single-file uploads on their own total', () => {
    expect(uploadProgressView({ loaded: 20, total: 80 }, null)).toEqual({ loaded: 20, total: 80 });
    expect(uploadProgressView({ loaded: 20, total: 80 }, { count: 1, index: 1, totalBytes: 80, completedBytes: 0 })).toEqual({ loaded: 20, total: 80 });
  });
});
