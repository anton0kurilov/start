import {train, type TrainingInput} from './train.ts'

self.onmessage = ({data}: MessageEvent<TrainingInput>) => {
    self.postMessage(train(data))
}
