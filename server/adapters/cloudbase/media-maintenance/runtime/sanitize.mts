import { Buffer } from 'node:buffer'
import process from 'node:process'
import { MediaProcessingError, processCommunityImage } from '../../media-processing/index.ts'

process.once('message', async (input: unknown) => {
  let result
  try {
    result = Buffer.isBuffer(input)
      ? { outcome: 'sanitized', variants: await processCommunityImage(input) }
      : { outcome: 'unavailable' }
  }
  catch (error) {
    if (!(error instanceof MediaProcessingError) || error.reason === 'processing-failed') {
      result = { outcome: 'unavailable' }
    }
    else {
      result = { outcome: error.reason === 'invalid-mime' || error.reason === 'animated' ? 'unsupported' : 'invalid' }
    }
  }
  process.send?.(result, () => process.disconnect?.())
})
