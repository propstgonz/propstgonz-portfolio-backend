def attemptRollback() {
  def hasRollback = sh(
    script: "docker image inspect ${env.IMAGE_NAME}:rollback > /dev/null 2>&1",
    returnStatus: true
  ) == 0

  if (hasRollback) {
    sh """
      docker tag ${env.IMAGE_NAME}:rollback ${env.IMAGE_NAME}:latest
      docker compose up -d --no-build --remove-orphans
    """
    echo "Rolled back to the previous working image."
  } else {
    echo 'No previous image to roll back to (first deploy on this host?) — manual intervention needed.'
  }
}

pipeline {
  agent any

  options {
    timeout(time: 25, unit: 'MINUTES')
    disableConcurrentBuilds()
    timestamps()
    buildDiscarder(logRotator(numToKeepStr: '20'))
  }

  environment {
    IMAGE_NAME = 'propstgonz-backend'
    ENV_SOURCE = '/var/jenkins_home/envs/propstgonz-portfolio-backend/.env'
  }

  stages {

    stage('Checkout') {
      steps {
        sh 'git config --global --add safe.directory ${WORKSPACE}'
        checkout scm
        script {
          env.GIT_SHA = sh(script: 'git rev-parse --short HEAD', returnStdout: true).trim()
        }
        echo "Building commit: ${env.GIT_SHA}"
      }
    }

    stage('Preflight') {
      steps {
        sh '''
          docker info > /dev/null || (echo "Docker daemon unreachable from this agent." && exit 1)
          if [ -f "$ENV_SOURCE" ]; then cp "$ENV_SOURCE" .env; else echo "WARN: $ENV_SOURCE not found, falling back to the workspace .env if there is one."; fi
          test -f .env || (echo ".env not found: put it at $ENV_SOURCE on the Jenkins host (outside the workspace, so it survives wipes)." && exit 1)
          docker compose config -q
        '''
      }
    }

    stage('Snapshot previous image') {
      steps {
        // The image of the running container, whatever its name is
        sh '''
          previous=$(docker inspect -f '{{.Image}}' propstgonz-backend 2>/dev/null || true)
          if [ -n "$previous" ]; then
            docker tag "$previous" "$IMAGE_NAME:rollback"
          else
            echo "No running propstgonz-backend: nothing to snapshot."
          fi
        '''
      }
    }

    stage('Build') {
      steps {
        retry(2) {
          timeout(time: 10, unit: 'MINUTES') {
            sh 'docker compose build --no-cache --pull'
          }
        }
      }
    }

    stage('Deploy') {
      steps {
        script {
          try {
            sh 'docker compose up -d --remove-orphans'
          } catch (err) {
            echo "docker compose up failed outright: ${err}"
            sh 'docker compose logs --tail=150 api || true'
            attemptRollback()
            error("Deploy command failed for ${env.GIT_SHA} — rolled back if a previous image was available.")
          }
        }
      }
    }

    stage('Health check') {
      steps {
        script {
          def healthy = false

          // The first start runs the migration before listening, hence the margin
          for (int i = 1; i <= 12; i++) {
            healthy = sh(
              script: "docker exec propstgonz-backend wget -q -O /dev/null -T 6 http://127.0.0.1:3000/health",
              returnStatus: true
            ) == 0
            if (healthy) {
              echo "Health check passed on attempt ${i}."
              break
            }
            echo "Attempt ${i}/12: not healthy yet — retrying in 5s..."
            sleep(time: 5, unit: 'SECONDS')
          }

          if (!healthy) {
            sh 'docker compose logs --tail=150 api || true'
            attemptRollback()
            error("Deploy of ${env.GIT_SHA} never became healthy — see logs above.")
          }
        }
      }
    }
  }

  post {
    success {
      echo "Backend deployed — commit ${env.GIT_SHA}."
    }
    failure {
      echo 'Build failed, or the deploy was not healthy and was rolled back — see the failed stage above for details.'
    }
  }
}
