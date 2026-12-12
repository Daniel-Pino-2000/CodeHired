import { Link, useNavigate } from 'react-router'
import { AlertsList } from '../components/AlertsList.tsx'
import { DigestSettings } from '../components/DigestSettings.tsx'
import { DeleteAccount } from '../components/DeleteAccount.tsx'
import { useAuthStore } from '../store/authStore.ts'
import { formatDate } from '../utils/format.ts'
import styles from './Account.module.css'

// The signed-in user's account. Behind ProtectedRoute, so `user` is always set here.
// Links to the profile, the saved jobs and the applications, the job alerts, and deleting the
// account.
export default function AccountPage () {
  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const navigate = useNavigate()
  if (!user) return null

  const handleLogout = async () => {
    navigate('/')
    await logout()
  }

  return (
    <section className={`container ${styles.page}`}>
      <title>Account · CodeHired</title>

      <h1>Your account</h1>

      <dl className={styles.details}>
        <div>
          <dt>Name</dt>
          <dd>{user.name}</dd>
        </div>
        <div>
          <dt>Email</dt>
          <dd>{user.email}</dd>
        </div>
        <div>
          <dt>Member since</dt>
          <dd><time dateTime={user.createdAt}>{formatDate(user.createdAt)}</time></dd>
        </div>
      </dl>

      <div className={styles.actions}>
        <Link to='/profile' className='button button-secondary'>Profile</Link>
        <Link to='/saved' className='button button-secondary'>Saved jobs</Link>
        <Link to='/applications' className='button button-secondary'>Applications</Link>
        <button type='button' className='button button-secondary' onClick={handleLogout}>Log out</button>
      </div>

      <section id='alerts' className={styles.alerts} aria-labelledby='alerts-heading'>
        <h2 id='alerts-heading'>Job alerts</h2>
        <p className={styles.hint}>An email with the new jobs that match each search, once a day or once a week.</p>
        <AlertsList />
      </section>

      <section id='digest' className={styles.alerts} aria-labelledby='digest-heading'>
        <h2 id='digest-heading'>Daily digest</h2>
        <p className={styles.hint}>
          The new jobs that use your skills, checked against what each posting asks for: the ones worth applying to,
          and the ones a requirement rules out. Also on <Link to='/today'>New for you</Link>.
        </p>
        <DigestSettings />
      </section>

      <section className={styles.alerts} aria-labelledby='delete-heading'>
        <h2 id='delete-heading'>Delete your account</h2>
        <p className={styles.hint}>Removes your account and everything you stored here: your profile, resume, saved jobs, applications, alerts and digests.</p>
        <DeleteAccount />
      </section>
    </section>
  )
}
