import { Link } from 'react-router'
import styles from './NotFound.module.css'
import { PageMeta } from '../components/PageMeta.tsx'

export default function NotFoundPage ({ message = "The page you're looking for doesn't exist." }: { message?: string }) {
  return (
    <section className={`container ${styles.page}`}>
      <PageMeta title='Page not found · CodeHired' description="This page doesn't exist on CodeHired. Search programming jobs instead." />
      <p className={styles.code}>404</p>
      <h1>Nothing to see here</h1>
      <p className={styles.message}>{message}</p>
      <Link to='/search' className='button button-primary'>Browse jobs</Link>
    </section>
  )
}
