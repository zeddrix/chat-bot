export declare function createStreamIterator<T>(source: AsyncGenerator<T, void, undefined>, onClose: () => void): AsyncIterableIterator<T>;
