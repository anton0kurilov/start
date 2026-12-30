import {createLocalDatabase} from '../../src/app/local-database.ts'
import {createRepository} from '../../src/app/repository.ts'
import {saveModel} from '../../src/learning/cache.ts'

// Run on an empty page of the preview origin before the application starts.
export async function seed(state: unknown) {
    const database = createLocalDatabase()
    const repository = await createRepository(database)
    try {
        await repository.replaceGuest(state)
        await saveModel(
            database,
            repository.profile,
            repository.state.modelState,
        )
    } finally {
        repository.close()
        database.close()
    }
}
