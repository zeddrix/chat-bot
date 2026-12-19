const finished = { done: true, value: undefined };
function ignore() {
    return;
}
export function createStreamIterator(source, onClose) {
    let closed = false;
    let ended = false;
    let release = ignore;
    const closedSignal = new Promise((resolve) => {
        release = resolve;
    });
    let queue = Promise.resolve();
    function close() {
        if (closed)
            return;
        closed = true;
        if (!ended) {
            try {
                onClose();
            }
            catch {
                ignore();
            }
        }
        release();
        source.return(undefined).then(ignore, ignore);
    }
    async function step() {
        if (closed || ended)
            return finished;
        let outcome;
        try {
            outcome = await Promise.race([source.next(), closedSignal.then(() => finished)]);
        }
        catch (error) {
            ended = true;
            if (closed)
                return finished;
            throw error;
        }
        if (outcome.done) {
            ended = true;
            return finished;
        }
        return { done: false, value: outcome.value };
    }
    const iterator = {
        next() {
            const result = queue.then(step);
            queue = result.then(ignore, ignore);
            return result;
        },
        return(value) {
            close();
            return Promise.resolve({ done: true, value });
        },
        throw(error) {
            close();
            return Promise.reject(error);
        },
        [Symbol.asyncIterator]() {
            return iterator;
        }
    };
    return iterator;
}
