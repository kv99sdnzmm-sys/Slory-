# SLORY
Application web installable pour apprendre les langues, avec et sans IA.

Elle tourne sur l'offre gratuite de Cloudflare. Quand le quota d'IA du jour est épuisé, le côté « Sans IA » reste disponible.

## Mise en ligne
Avec ce dépôt public sur GitHub, ouvrir `https://deploy.workers.cloudflare.com/?url=https://github.com/kv99sdnzmm-sys/Slory-`. Cloudflare crée la base, l'IA et la vérification des rappels.

## Après la mise en ligne
Dans Cloudflare : Workers & Pages → slory → Settings → Variables and Secrets, ajouter deux entrées de type **Secret** :

- `ADMIN_KEY` : votre clé de modération, 16 caractères ou plus. La page de modération est à l'adresse `/admin.html`.
- `CONTACT` : l'adresse e-mail affichée dans la politique de confidentialité.

## À savoir
- Notifications sur iPhone : il faut d'abord ajouter SLORY à l'écran d'accueil (iOS 16.4 ou plus).
- Rappels : au plus 160 personnes par créneau d'une heure avec ce réglage.
- Mot de passe oublié : avec le code de secours donné à l'inscription. Aucun e-mail n'est envoyé.
- L'âge (15 ans) est déclaré par la personne, il n'est pas vérifié.
- La politique de confidentialité est un texte de départ : à relire avant d'ouvrir le site au public, et à compléter par des mentions légales.
